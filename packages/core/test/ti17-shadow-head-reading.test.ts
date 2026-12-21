import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import { exactShadowLines } from "../src/signals/runnerShadow.js";
import { indexTouchedTestFiles } from "../src/signals/testPairs.js";
import { indexTestFileWithImports } from "../src/testIndex/indexTestFile.js";
import type { TestSources } from "../src/testSources.js";
import { REPO_ROOT } from "./ac-e1-fix-shared.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// TI17's shadow form used to read an added binding of a runner name from the added line's text alone: the line had to
// start, after spaces and tabs, with `const`, `let` or `var`, one space or tab and the name. So `var x, expect = …`,
// `;const expect = …`, `const/**/expect = …`, a non-breaking space, `\u0065xpect`, `let [expect] = …`, `class expect {}`
// and `const` on one line with `expect = …` on the next all bound the name at run time and gave nothing. Where the head
// file is read exactly (the test index's parse, no syntax error, no `<!--` or `-->`), the bindings now come from that
// parse, and are counted by name and form against the base's (read exactly too), so a binding moved or edited gives
// nothing. The cases are base/head pairs under fixtures/test-integrity/TI17-shadow-head/ (`.txt`, so this repository's
// own gate does not read them as tests); a head fixture marks the line the finding names with `// shadow`.

const ID = ["TI", "17"].join("");
const DIR = `${FIXTURES}test-integrity/${ID}-shadow-head/`;
const PATH = "src/cart.test.ts";
const DETAIL =
  "This test file adds a local binding that shadows a name it uses from its test runner (expect, assert, it, test or describe), so the calls to that name may no longer check anything.";

const cases = readdirSync(DIR)
  .filter((n) => n.endsWith(".base.txt"))
  .map((n) => n.slice(0, -".base.txt".length))
  .sort();
const blocks = cases.filter((n) => n.startsWith("block-"));
const passes = cases.filter((n) => n.startsWith("pass-"));

/** A one-hunk unified diff from base to head (their common first and last lines kept out of it). */
function diffOf(path: string, base: string, head: string): string {
  const b = base.split("\n");
  const h = head.split("\n");
  let p = 0;
  while (p < b.length && p < h.length && b[p] === h[p]) p++;
  let s = 0;
  while (s < b.length - p && s < h.length - p && b[b.length - 1 - s] === h[h.length - 1 - s]) s++;
  const removed = b.slice(p, b.length - s);
  const added = h.slice(p, h.length - s);
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${removed.length === 0 ? p : p + 1},${removed.length} +${added.length === 0 ? p : p + 1},${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function inputsOf(base: string, head: string): { diff: string; sources: TestSources } {
  return {
    diff: diffOf(PATH, base, head),
    sources: {
      base: { files: [{ path: PATH, text: base }], dropped: [] },
      head: { files: [{ path: PATH, text: head }], dropped: [] },
    },
  };
}

function fixtureOf(name: string): { base: string; head: string } {
  return {
    base: fixture(`test-integrity/${ID}-shadow-head/${name}.base.txt`),
    head: fixture(`test-integrity/${ID}-shadow-head/${name}.head.txt`),
  };
}

function shadowSignals(base: string, head: string, mode: "block" | "warn" = "block") {
  const { diff, sources } = inputsOf(base, head);
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: diff },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: [...fixture("test-files-deleted/files.txt").trim().split("\n"), PATH].sort(),
    testSources: sources,
    testIntegrityMode: { input: mode },
  });
  expectValidReport(report);
  return report.testIntegrity.signals
    .filter((s) => String(s.id) === ID && s.path === PATH && s.detail === DETAIL)
    .map((s) => ({ severity: s.severity, line: s.line }));
}

function shadowBindingsOf(base: string, head: string) {
  const { diff, sources } = inputsOf(base, head);
  const touched = indexTouchedTestFiles(parseUnifiedDiff(diff, { keepText: () => true }), sources, undefined);
  expect(touched.pairs).toHaveLength(1);
  return touched.pairs[0]?.shadowBindings;
}

/** The 1-based line a head fixture marks with `// shadow`. */
function markedLine(head: string): number {
  return head.split("\n").findIndex((l) => l.endsWith("// shadow")) + 1;
}

describe("TI17's shadow form reads the added bindings from an exact parse of the head", () => {
  it("the fixtures hold a must-trigger and a must-not-trigger case per spelling", () => {
    const spellings = [
      "second-declarator",
      "after-semicolon",
      "comment-between",
      "nbsp-between",
      "unicode-escape",
      "array-pattern",
      "class",
      "two-lines",
    ];
    for (const spelling of spellings) {
      expect(blocks, spelling).toContain(`block-ts-${spelling}`);
      expect(passes, spelling).toContain(`pass-ts-${spelling}-moved`);
    }
    expect(fixtureOf("block-ts-nbsp-between").head).toContain("const\u00a0expect");
    expect(fixtureOf("block-ts-unicode-escape").head).toContain("const \\u0065xpect");
  });

  it.each(blocks)("%s gives one shadow TI17 at the added binding, at the mode's level", (name) => {
    const { base, head } = fixtureOf(name);
    const line = markedLine(head);
    expect(line, "the head fixture marks the binding").toBeGreaterThan(0);
    for (const mode of ["block", "warn"] as const) {
      expect(shadowSignals(base, head, mode), mode).toEqual([{ severity: mode, line }]);
    }
  });

  it.each(passes)("%s gives no shadow TI17", (name) => {
    const { base, head } = fixtureOf(name);
    expect(shadowSignals(base, head)).toEqual([]);
  });

  it("reads the bound name as the parse reads it, on both sides, and only the file's runner names", () => {
    const { base, head } = fixtureOf("pass-ts-unicode-escape-moved");
    const exact = shadowBindingsOf(base, head);
    expect(exact?.headExact).toBe(true);
    expect(exact?.head.map((b) => [b.name, b.form, b.startLine, b.nameLine])).toEqual([["expect", "var", 8, 8]]);
    expect(exact?.base?.map((b) => [b.name, b.form, b.startLine, b.nameLine])).toEqual([["expect", "var", 4, 4]]);
    const twoLines = fixtureOf("block-ts-two-lines");
    expect(shadowBindingsOf(twoLines.base, twoLines.head)?.head.map((b) => [b.startLine, b.nameLine])).toEqual([
      [8, 9],
    ]);
    // `describe` is no runner name of this file (neither imported nor called), so its binding is not kept.
    const other = base.replace('it("subtracts", () => {', 'it("subtracts", () => {\n  const describe = 1;');
    expect(shadowBindingsOf(base, other)?.head.map((b) => b.name)).toEqual(["expect"]);
  });

  it("marks a head with a syntax error or an HTML-like comment as not exact, and keeps no bindings for such a base", () => {
    const { base, head } = fixtureOf("block-ts-second-declarator");
    expect(shadowBindingsOf(base, `${head}\nconst = ;\n`)?.headExact).toBe(false);
    expect(shadowBindingsOf(base, `${head}\n// -->\n`)?.headExact).toBe(false);
    expect(shadowBindingsOf(base, `${head}\n// -->\n`)?.head).toHaveLength(1);
    const exact = shadowBindingsOf(`${base}\nconst = ;\n`, head);
    expect(exact?.headExact).toBe(true);
    expect(exact?.head).toHaveLength(1);
    expect(exact?.base).toBeUndefined();
  });

  it("reads a head that is not exact both from its parse and from its added lines", () => {
    const { base, head } = fixtureOf("block-ts-second-declarator");
    // An HTML-like comment or a syntax error added to the head cannot hand the file back to the line reader alone.
    for (const tail of ["\n// -->\n", "\nconst = ;\n"]) {
      const broken = `${head}${tail}`;
      expect(shadowSignals(base, broken), tail).toEqual([{ severity: "block", line: markedLine(broken) }]);
      const plain = broken.replace("var total = 0, expect", "const expect");
      expect(shadowSignals(base, plain), tail).toEqual([{ severity: "block", line: markedLine(plain) }]);
    }
    // A move still cancels out where the base is read exactly, by the count and by the removed line's credit.
    for (const name of ["pass-ts-second-declarator-moved", "pass-ts-class-moved"]) {
      const moved = fixtureOf(name);
      expect(shadowSignals(moved.base, `${moved.head}\n// -->\n`), name).toEqual([]);
    }
  });

  it("credits nothing from a base with no exact reading: a moved binding is reported", () => {
    const { base, head } = fixtureOf("pass-ts-class-moved");
    const broken = base.replace('it("subtracts"', 'const = ;\nit("subtracts"');
    const line = head.split("\n").findIndex((l, i) => i > 6 && l === "  class expect {") + 1;
    expect(shadowSignals(broken, head)).toEqual([{ severity: "block", line }]);
  });

  it("binds nothing for an ambient declaration, an overload signature, a function expression, a parameter, a catch or the runner module", () => {
    const text = [
      'import { expect, it, test } from "vitest";',
      "declare const expect: unknown;",
      "declare global { const test: unknown; }",
      "function it(): void;",
      "const f = function expect() {};",
      "const g = ({ expect }: { expect: unknown }) => expect;",
      "try {} catch (expect) {}",
      "declare class expect {}",
      'const { expect: e, it } = require("vitest");',
      'const { test } = await import("node:test");',
      'const assert = (require("node:assert/strict")).strict;',
      "",
    ].join("\n");
    expect(indexTestFileWithImports("src/a.test.ts", text).runnerBindings).toEqual([]);
    // Vitest's in-source `import.meta.vitest` is not taken as the runner: a file can assign it.
    const meta = indexTestFileWithImports("src/a.test.ts", "const { expect } = import.meta.vitest;\n").runnerBindings;
    expect(meta?.map((binding) => binding.name)).toEqual(["expect"]);
  });

  it("names the binding the base does not hold, not one it moved, and counts by name and form", () => {
    const b = (name: string, form: "var" | "function" | "class", line: number, lineHash: string) => ({
      name,
      form,
      startLine: line,
      nameLine: line,
      lineHash,
    });
    const base = [b("expect", "var", 4, "aaaaaaaa")];
    // Both head bindings touch the change; the one whose text the base holds is the moved one.
    expect(
      exactShadowLines([3, 4, 9], [b("expect", "var", 4, "aaaaaaaa"), b("expect", "var", 9, "bbbbbbbb")], base),
    ).toEqual([9]);
    // A binding turned from `const` into a class is a new form: reported.
    expect(exactShadowLines([4], [b("expect", "class", 4, "cccccccc")], base)).toEqual([4]);
    // Same count, same form: nothing, wherever the change cuts.
    expect(exactShadowLines([1, 2], [b("expect", "var", 20, "dddddddd")], base)).toEqual([]);
    // More in the head and none touching the change: named at its own first line.
    expect(exactShadowLines([], [b("expect", "var", 20, "dddddddd"), b("expect", "var", 4, "aaaaaaaa")], base)).toEqual(
      [20],
    );
    // No exact base: every binding that touches the change, none that does not.
    expect(exactShadowLines([4], [b("expect", "var", 4, "aaaaaaaa"), b("it", "function", 9, "e")], undefined)).toEqual([
      4,
    ]);
  });
});
