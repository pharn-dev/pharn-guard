import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { shadowBindingLines } from "../src/signals/runnerShadow.js";
import { exitCallLines, isTestRunSetupFile } from "../src/signals/ti03Exit.js";
import { indexTestFile, indexTestFileWithImports } from "../src/testIndex/indexTestFile.js";
import { pythonIndexFromRaw } from "../src/testIndex/pythonRaw.js";
import { MAX_TEST_INDEX_CHARS } from "../src/testIndex/types.js";

const NODE_EXIT = ["process", "exit"].join(".");

function tests(text: string, path = "src/x.test.ts") {
  const result = indexTestFile(path, text);
  if (!result.parsed) throw new Error(`refused: ${result.reason}`);
  return result.tests;
}

/** The `underFalseIf` flag of each assertion of the first test of `it("t", () => { <body> });`. */
function falseFlags(body: string): Array<true | undefined> {
  const text = `it("t", () => {\n${body}\n});\n`;
  return (tests(text)[0]?.assertions ?? []).map((a) => a.underFalseIf);
}

describe("TestAssertion.underFalseIf", () => {
  it.each([["false"], ["null"], ["undefined"], ["0"], ['""'], ["''"], ["!true"], ["!1"]])(
    "is set under if (%s)",
    (condition) => {
      expect(falseFlags(`if (${condition}) { expect(1).toBe(1); }`)).toEqual([true]);
    },
  );

  it("is absent under a real condition, parentheses, the else branch, a ternary and while (false)", () => {
    expect(falseFlags("if (cond) { expect(1).toBe(1); }")).toEqual([undefined]);
    expect(falseFlags("if ((false)) { expect(1).toBe(1); }")).toEqual([undefined]);
    expect(falseFlags("if (false) { } else { expect(1).toBe(1); }")).toEqual([undefined]);
    expect(falseFlags("false ? expect(1).toBe(1) : 0;")).toEqual([undefined]);
    expect(falseFlags("while (false) { expect(1).toBe(1); }")).toEqual([undefined]);
    expect(falseFlags("if (1) { expect(1).toBe(1); }")).toEqual([undefined]);
  });

  it("is set for an assertion of the then-branch only, and the key is absent elsewhere", () => {
    const text = `it("t", () => {\n  if (false) expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n`;
    const assertions = tests(text)[0]?.assertions ?? [];
    expect(assertions.map((a) => "underFalseIf" in a)).toEqual([true, false]);
  });

  it("does not mark the assertions of an it that sits whole under if (false)", () => {
    const text = `if (false) {\n  it("t", () => {\n    expect(1).toBe(1);\n  });\n}\n`;
    expect(tests(text)[0]?.assertions.map((a) => "underFalseIf" in a)).toEqual([false]);
  });
});

/** The `bodySkip` line of the first test of a source whose body is `<statements>` on lines 2 and on. */
function bodySkipOf(statements: string, head = 'it("t", (ctx) => {', path = "src/x.test.ts"): number | undefined {
  return tests(`${head}\n${statements}\n  expect(1).toBe(1);\n});\n`, path)[0]?.bodySkip;
}

describe("TestBlock.bodySkip", () => {
  it("is set for ctx, context and this, also after a plain statement", () => {
    expect(bodySkipOf("  ctx.skip();")).toBe(2);
    expect(bodySkipOf("  context.skip();", 'it("t", (context) => {')).toBe(2);
    expect(bodySkipOf("  this.skip();", 'it("t", function () {', "src/x.test.js")).toBe(2);
    expect(bodySkipOf("  const a = 1;\n  ctx.skip();")).toBe(3);
  });

  it("follows the first argument: none, a string, a template without substitution and true count", () => {
    expect(bodySkipOf('  ctx.skip("note");')).toBe(2);
    expect(bodySkipOf("  ctx.skip('note');")).toBe(2);
    expect(bodySkipOf("  ctx.skip(`m`);")).toBe(2);
    expect(bodySkipOf("  ctx.skip(true);")).toBe(2);
    expect(bodySkipOf('  ctx.skip(true, "note");')).toBe(2);
  });

  it("is absent for false, a variable and a template with a substitution; the second call counts", () => {
    expect(bodySkipOf("  ctx.skip(false);")).toBeUndefined();
    expect(bodySkipOf("  ctx.skip(cond);")).toBeUndefined();
    expect(bodySkipOf(`  ctx.skip(\`${"$"}{x}\`);`)).toBeUndefined();
    expect(bodySkipOf("  ctx.skip(cond);\n  ctx.skip();")).toBe(3);
  });

  it("is absent behind a condition, a return, a try, for a destructured parameter, another receiver, this in an arrow and an expression body", () => {
    expect(bodySkipOf("  if (x) ctx.skip();")).toBeUndefined();
    expect(bodySkipOf("  if (x) { ctx.skip(); }")).toBeUndefined();
    expect(bodySkipOf("  if (x) return;\n  ctx.skip();")).toBeUndefined();
    expect(bodySkipOf("  try { a(); } catch {}\n  ctx.skip();")).toBeUndefined();
    expect(bodySkipOf("  skip();", 'it("t", ({ skip }) => {')).toBeUndefined();
    expect(bodySkipOf("  other.skip();")).toBeUndefined();
    expect(bodySkipOf("  this.skip();", 'it("t", () => {', "src/x.test.js")).toBeUndefined();
    expect(tests('it("t", (ctx) => ctx.skip());\n')[0]?.bodySkip).toBeUndefined();
  });
});

function runnerOf(text: string, path = "src/x.test.ts") {
  const indexed = indexTestFileWithImports(path, text);
  if (indexed.runner === undefined) throw new Error("no runner field");
  return indexed.runner;
}

describe("the runner names of a file", () => {
  it("takes the local names of ES imports from the six runner modules", () => {
    expect(runnerOf('import { expect, it } from "vitest";\n').imported).toEqual(["expect", "it"]);
    expect(runnerOf('import * as assert from "node:assert";\n').imported).toEqual(["assert"]);
    expect(runnerOf('import assert from "assert";\n').imported).toEqual(["assert"]);
    expect(runnerOf('import { strict as assert } from "node:assert";\n').imported).toEqual(["assert"]);
    expect(runnerOf('import { expect as e } from "vitest";\n').imported).toEqual([]);
    expect(runnerOf('import { test, describe } from "@jest/globals";\n').imported).toEqual(["describe", "test"]);
    expect(runnerOf('import { expect } from "chai";\nimport { it } from "node:test";\n').imported).toEqual([
      "expect",
      "it",
    ]);
  });

  it("takes names bound from a runner module by require, not a rename", () => {
    expect(runnerOf('const assert = require("node:assert");\n').imported).toEqual(["assert"]);
    expect(runnerOf('const assert = require("node:assert").strict;\n').imported).toEqual(["assert"]);
    expect(runnerOf('const { expect, it: t } = require("vitest");\n').imported).toEqual(["expect"]);
  });

  it("does not count a module outside the six, a type-only import or node:assert/strict", () => {
    expect(runnerOf('import { expect } from "@playwright/test";\n').imported).toEqual([]);
    expect(runnerOf('import assert from "node:assert/strict";\n').imported).toEqual([]);
    expect(runnerOf('import assert from "assert/strict";\n').imported).toEqual([]);
    expect(runnerOf('import type { expect } from "vitest";\n').imported).toEqual([]);
    expect(runnerOf('const x = require("vitest");\n').imported).toEqual([]);
  });

  it("takes called names with no binding anywhere as globals", () => {
    const text = 'it("t", () => {\n  expect(1).toBe(1);\n  assert.equal(1, 1);\n});\n';
    expect(runnerOf(text).global).toEqual(["assert", "expect", "it"]);
    expect(runnerOf(`${text}function expect() {}\n`).global).toEqual(["assert", "it"]);
    expect(runnerOf(`import { assert } from "./mine";\n${text}`).global).toEqual(["expect", "it"]);
    expect(runnerOf(`${text}const run = (it) => it;\n`).global).toEqual(["assert", "expect"]);
  });
});

describe("indexTestFileWithImports", () => {
  it("gives a parsed file a runner field", () => {
    const indexed = indexTestFileWithImports("src/x.test.ts", 'import { it } from "vitest";\n');
    expect(indexed.runner).toEqual({ imported: ["it"], global: [] });
  });

  it("leaves runner out entirely on every refusal", () => {
    const refusals = [
      indexTestFileWithImports("src/x.test.ts", "x".repeat(MAX_TEST_INDEX_CHARS + 1)),
      indexTestFileWithImports("src/x.test.ts", "let = = = ;\n".repeat(30)),
      indexTestFileWithImports(1 as unknown as string, "x"),
    ];
    for (const refused of refusals) {
      expect(refused.result.parsed).toBe(false);
      expect("runner" in refused).toBe(false);
      expect(refused.imports).toEqual([]);
    }
  });
});

describe("Python raw output: underFalseIf", () => {
  const raw = (assertion: Record<string, unknown>) =>
    JSON.stringify([
      {
        id: 0,
        parsed: true,
        normalized: "",
        tests: [
          {
            kind: "test",
            name: "test_a",
            path: ["test_a"],
            line: 1,
            endLine: 2,
            modifiers: [],
            bodyStart: 0,
            bodyEnd: 0,
            assertions: [
              { chain: "assert ==", line: 2, awaited: false, inTryCatch: false, afterEarlyReturn: false, ...assertion },
            ],
          },
        ],
        mocks: [],
      },
    ]);

  it("accepts true and keeps it", () => {
    const mapped = pythonIndexFromRaw(raw({ underFalseIf: true }), 1);
    if (!mapped.available) throw new Error(mapped.detail);
    const result = mapped.results[0];
    expect(result?.parsed && result.tests[0]?.assertions[0]?.underFalseIf).toBe(true);
  });

  it("leaves the key out of an assertion that does not carry it", () => {
    const mapped = pythonIndexFromRaw(raw({}), 1);
    if (!mapped.available) throw new Error(mapped.detail);
    const result = mapped.results[0];
    expect(result?.parsed && "underFalseIf" in (result.tests[0]?.assertions[0] ?? {})).toBe(false);
  });

  it("refuses false and a string as bad-output, naming the field and not the value", () => {
    for (const value of [false, "yes"]) {
      const mapped = pythonIndexFromRaw(raw({ underFalseIf: value }), 1);
      expect(mapped.available).toBe(false);
      if (!mapped.available) {
        expect(mapped.reason).toBe("bad-output");
        expect(mapped.detail).toContain("underFalseIf");
        expect(mapped.detail).not.toContain("yes");
      }
    }
  });
});

function fileOf(path: string, hunks: Array<{ added: string[]; removed?: string[] }>): DiffFile {
  let line = 1;
  return {
    path,
    oldPath: path,
    status: "modified",
    addedLines: [],
    hunks: hunks.map((hunk) => ({
      oldStart: line,
      newStart: line,
      added: hunk.added.map((text) => ({ line: line++, text })),
      removed: (hunk.removed ?? []).map((text, i) => ({ line: i + 1, text })),
    })),
  };
}

/** Every removed line of a file, as if an exact reading of the base started a declaration on each. */
function everyRemovedLine(file: DiffFile): Set<number> {
  return new Set((file.hunks ?? []).flatMap((hunk) => hunk.removed.map((entry) => entry.line)));
}

describe("shadowBindingLines", () => {
  const NAMES = new Set(["expect", "assert", "it", "test", "describe"]);
  const lines = (...added: string[]) => shadowBindingLines(fileOf("a.test.ts", [{ added }]), NAMES, new Set());
  const shadowLines = (file: DiffFile) => shadowBindingLines(file, NAMES, everyRemovedLine(file));

  it("reads const, let, var, function, async function and a generator function", () => {
    expect(lines("const expect = 1;", "let assert = 2;", "var it = 3;")).toEqual([1, 2, 3]);
    expect(lines("  function test() {}", "async function describe() {}", "function* expect() {}")).toEqual([1, 2, 3]);
    expect(lines("function *it() {}", "async  function  assert(){}")).toEqual([1, 2]);
  });

  it("ends the name at a non-identifier character and never matches a longer name", () => {
    expect(lines("const expected = 1;", "const items = [];", "let assertion;", "function testHelper() {}")).toEqual([]);
    expect(lines("const itÀ = 1;", "const test$ = 2;", "const test_ = 3;", "const test1 = 4;")).toEqual([]);
    expect(lines("const it;", "let test=1", "var assert,", "function describe(")).toEqual([1, 2, 3, 4]);
    expect(lines("functionit() {}", "constexpect = 1;")).toEqual([]);
  });

  it("does not read a destructuring, an export, a rename or a line that does not start with the keyword", () => {
    expect(lines("const { expect } = x;", "export const expect = 1;", "foo(); const it = 1;")).toEqual([]);
  });

  it("lets a removed binding account for one added binding of the same name and form, and no more", () => {
    const hunks = [
      { added: ["const expect = 1;", "const expect = 2;", "function it() {}"], removed: ["const expect = 0;"] },
    ];
    expect(shadowLines(fileOf("a.test.ts", hunks))).toEqual([2, 3]);
    const moved = [{ added: ["let assert = 1;"] }, { added: [], removed: ["let assert = 1;"] }];
    expect(shadowLines(fileOf("a.test.ts", moved))).toEqual([]);
    const otherForm = [{ added: ["function expect() {}"], removed: ["const expect = 0;"] }];
    expect(shadowLines(fileOf("a.test.ts", otherForm))).toEqual([1]);
  });

  it("lets only a removed line the base reads as a declaration account for an added binding", () => {
    const moved = fileOf("a.test.ts", [{ added: ["const expect = 1;"], removed: ["const expect = 1;"] }]);
    expect(shadowBindingLines(moved, NAMES, new Set([1])), "a removed declaration accounts for it").toEqual([]);
    expect(shadowBindingLines(moved, NAMES, new Set()), "a removed line in a string does not").toEqual([1]);
    expect(shadowBindingLines(moved, NAMES, new Set([2])), "nor does a declaration on another line").toEqual([1]);
  });

  it("reads a require of a runner module as the runner itself, not a shadow (CORE-618)", () => {
    expect(
      lines(
        'const assert = require("node:assert");',
        "let assert = require('assert');",
        'var assert = require("node:assert/strict");',
        'const assert = require("assert/strict");',
        'const expect = require("vitest").expect;',
        "const { expect } = require('@jest/globals');",
        'const expect = require( "chai" ) . expect ; // runner',
        'const test = require("node:test")',
      ),
    ).toEqual([]);
  });

  it("still reports a require of any other module, or a runner require with more after it", () => {
    expect(
      lines(
        'const assert = require("./local-stub");',
        'const expect = require("@playwright/test").expect;',
        'const assert = require("node:assert") || stub;',
        'const assert = require("node:assert"); assert.ok = () => {};',
        'const assert = require("node:assert"',
        "const assert = require(`node:assert`);",
        'const assert = require("node:\\assert");',
        'const expect = require("chai").;',
        'const assert = () => require("node:assert");',
        'const assert == require("node:assert");',
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("never reads a function form as a runner require", () => {
    expect(lines('function assert() { return require("node:assert"); }')).toEqual([1]);
  });
});

describe("exitCallLines", () => {
  const js = (hunks: Array<{ added: string[]; removed?: string[] }>) =>
    exitCallLines(fileOf("a.test.ts", hunks), false);
  const py = (hunks: Array<{ added: string[]; removed?: string[] }>) => exitCallLines(fileOf("test_a.py", hunks), true);

  it("reads a line that starts with the exit call", () => {
    expect(js([{ added: [`  ${NODE_EXIT}(0);`, `${NODE_EXIT} (1)`] }])).toEqual([1, 2]);
    expect(py([{ added: ["    os._exit(0)", "sys.exit (1)", "  sys.exit()"] }])).toEqual([1, 2, 3]);
  });

  it("reads none of the line-start misses, a longer name or a comment", () => {
    expect(
      js([
        {
          added: [
            `if (failed) ${NODE_EXIT}(1);`,
            `return ${NODE_EXIT}();`,
            `x && ${NODE_EXIT}(1);`,
            "process.exitCode = 1;",
            `// ${NODE_EXIT}(0)`,
          ],
        },
      ]),
    ).toEqual([]);
    expect(py([{ added: ["from sys import exit", "exit(1)", "raise SystemExit", "# sys.exit(1)"] }])).toEqual([]);
    expect(js([{ added: ["sys.exit(1)"] }])).toEqual([]);
    expect(py([{ added: [`${NODE_EXIT}(1)`] }])).toEqual([]);
  });

  it("accounts a removed line of the same text anywhere in the file (a move)", () => {
    expect(js([{ added: [], removed: [`  ${NODE_EXIT}(1);`] }, { added: [`${NODE_EXIT}(1);`] }])).toEqual([]);
  });

  it("accounts a removed line for an added one of the same hunk and token (an edit)", () => {
    expect(py([{ added: ["sys.exit(2)"], removed: ["sys.exit(1)"] }, { added: ["sys.exit(3)"] }])).toEqual([2]);
    expect(py([{ added: ["os._exit(2)"], removed: ["sys.exit(1)"] }])).toEqual([1]);
  });

  it("lets three identical added lines against two removed give one finding", () => {
    const same = `${NODE_EXIT}(1);`;
    expect(js([{ added: [same, same, same], removed: [same, same] }])).toEqual([3]);
  });
});

describe("isTestRunSetupFile", () => {
  it("names conftest.py, vitest.setup, jest.setup and setupTests with a JS/TS extension, in any directory", () => {
    for (const path of [
      "conftest.py",
      "pkg/conftest.py",
      "vitest.setup.ts",
      "a/b/jest.setup.js",
      "src/setupTests.ts",
      "setupTests.mjs",
    ]) {
      expect(isTestRunSetupFile(path), path).toBe(true);
    }
    for (const path of [
      "conftest.txt",
      "vitest.setup.py",
      "vitest.setup",
      "setupTests.json",
      "my.conftest.py",
      "tools/cli.py",
    ]) {
      expect(isTestRunSetupFile(path), path).toBe(false);
    }
  });
});
