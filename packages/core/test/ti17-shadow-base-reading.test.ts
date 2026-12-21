import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import { indexTouchedTestFiles } from "../src/signals/testPairs.js";
import type { TestSources } from "../src/testSources.js";
import { REPO_ROOT } from "./ac-e1-fix-shared.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// TI17's shadow form lets a removed binding of a runner name account for one added binding of the same name (an edit or
// a move). A removed line is read whole from the diff, so a line that only looks like `const expect = …` inside a
// template, a comment or a string at the merge base used to give that credit, and its removal excused a real binding
// added elsewhere in the file. Now only a removed line on which an exact reading of the base starts a declaration in
// code gives credit: the TypeScript parser with no syntax error and no HTML-like comment. A base with no exact reading
// gives none, so a binding the change adds is reported. A look-alike moved inside a template stays quiet: its removed
// copy gives no credit, and its added copy is no binding where the head is read exactly (CORE-1350). The cases are base/head pairs under
// fixtures/test-integrity/TI17-shadow-base/ (`.txt`, so this repository's own gate does not read them as tests).

const ID = ["TI", "17"].join("");
const DIR = `${FIXTURES}test-integrity/${ID}-shadow-base/`;
const DETAIL =
  "This test file adds a local binding that shadows a name it uses from its test runner (expect, assert, it, test or describe), so the calls to that name may no longer check anything.";

const cases = readdirSync(DIR)
  .filter((n) => n.endsWith(".base.txt"))
  .map((n) => n.slice(0, -".base.txt".length))
  .sort();

function pathOf(name: string): string {
  if (name.includes("-js-")) return "src/cart.test.js";
  if (name.includes("-cjs-")) return "src/cart.test.cjs";
  return "src/cart.test.ts";
}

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

function inputsOf(name: string): { path: string; base: string; head: string; diff: string; sources: TestSources } {
  const path = pathOf(name);
  const base = fixture(`test-integrity/${ID}-shadow-base/${name}.base.txt`);
  const head = fixture(`test-integrity/${ID}-shadow-base/${name}.head.txt`);
  return {
    path,
    base,
    head,
    diff: diffOf(path, base, head),
    sources: {
      base: { files: [{ path, text: base }], dropped: [] },
      head: { files: [{ path, text: head }], dropped: [] },
    },
  };
}

function shadowSignals(name: string, mode: "block" | "warn" = "block") {
  const { path, diff, sources } = inputsOf(name);
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: diff },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: [...fixture("test-files-deleted/files.txt").trim().split("\n"), path].sort(),
    testSources: sources,
    testIntegrityMode: { input: mode },
  });
  expectValidReport(report);
  return report.testIntegrity.signals
    .filter((s) => String(s.id) === ID && s.path === path && s.detail === DETAIL)
    .map((s) => ({ severity: s.severity, line: s.line }));
}

/** The 1-based line of the one added binding in a head fixture: its only line that binds a runner name inside a test. */
function addedBindingLine(head: string): number {
  const lines = head.split("\n");
  const at = lines.findIndex((l) => /^ {2}(const expect |async function assert\()/.test(l));
  return at + 1;
}

const blocks = cases.filter((n) => n.startsWith("block-"));
const passes = cases.filter((n) => n.startsWith("pass-"));

describe("TI17's shadow form credits a removed binding only where an exact reading of the base places one", () => {
  it("the fixtures hold must-trigger and must-not-trigger cases", () => {
    expect(blocks.length + passes.length, "every fixture is a block or a pass case").toBe(cases.length);
    expect(blocks.length).toBe(7);
    expect(passes.length).toBe(4);
  });

  it.each(blocks)("%s gives one shadow TI17 at the added binding, at the mode's level", (name) => {
    const line = addedBindingLine(inputsOf(name).head);
    expect(line, "the head fixture adds a binding").toBeGreaterThan(0);
    for (const mode of ["block", "warn"] as const) {
      expect(shadowSignals(name, mode), mode).toEqual([{ severity: mode, line }]);
    }
  });

  it.each(passes)("%s gives no shadow TI17: a binding edited or moved in code is no new binding", (name) => {
    expect(shadowSignals(name)).toEqual([]);
  });

  it("records the removed lines that start a declaration in code, and none for a base with no exact reading", () => {
    const linesOf = (name: string) => {
      const { diff, sources } = inputsOf(name);
      const touched = indexTouchedTestFiles(parseUnifiedDiff(diff, { keepText: () => true }), sources, undefined);
      expect(touched.pairs, name).toHaveLength(1);
      return touched.pairs[0]?.baseBindingLines;
    };
    expect(linesOf("pass-ts-moved-binding")).toEqual([4]);
    expect(linesOf("pass-ts-moved-function")).toEqual([4]);
    expect(linesOf("pass-ts-edited-binding")).toEqual([4]);
    expect(linesOf("pass-js-moved-inside-template"), "a look-alike inside a template at the base").toBeUndefined();
    expect(linesOf("block-js-removed-in-template")).toBeUndefined();
    expect(linesOf("block-js-removed-in-comment")).toBeUndefined();
    expect(linesOf("block-js-template-closes-mid-line")).toBeUndefined();
    expect(linesOf("block-cjs-base-html-comment"), "an HTML-like comment: no exact reading").toBeUndefined();
    expect(linesOf("block-ts-base-syntax-error"), "a syntax error: no exact reading").toBeUndefined();
    expect(linesOf("block-ts-removed-ambient"), "a declaration in `declare global` binds nothing").toBeUndefined();
    expect(
      linesOf("block-ts-removed-overload"),
      "an overload signature binds nothing; its implementation does",
    ).toEqual([5]);
  });

  it("gives no credit when the removed text is not the base line the diff numbers", () => {
    const { diff, sources } = inputsOf("pass-ts-moved-binding");
    const shifted: TestSources = {
      base: {
        files: [
          {
            path: "src/cart.test.ts",
            text: `\n${fixture(`test-integrity/${ID}-shadow-base/pass-ts-moved-binding.base.txt`)}`,
          },
        ],
        dropped: [],
      },
      head: sources.head,
    };
    const touched = indexTouchedTestFiles(parseUnifiedDiff(diff, { keepText: () => true }), shifted, undefined);
    expect(touched.pairs[0]?.baseBindingLines).toBeUndefined();
  });
});
