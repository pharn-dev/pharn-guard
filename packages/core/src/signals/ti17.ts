import type { DiffFile } from "../diff/unified.js";
import type { TestIntegritySignal } from "../report.js";
import { isTestFile } from "../testFiles.js";
import type { TestSourceSide, TestSources } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { addedLinesOf, alwaysTrueHelperLines, alwaysTrueMatcherLines } from "./alwaysTrue.js";
import { exactShadowLines, shadowBindingLines } from "./runnerShadow.js";
import { newSelfComparisonLines, selfComparisonLines } from "./selfComparison.js";
import { type LineStringSpans, pythonStringSpans } from "./stringSpans.js";
import { testLanguage } from "./testLines.js";
import type { ComparedTestFile, TouchedTests } from "./testPairs.js";
import { wildcardReplacementLines } from "./wildcardExpected.js";

/** The fixed detail of the shadow form: no name, count or diff text. */
const SHADOW_DETAIL =
  "This test file adds a local binding that shadows a name it uses from its test runner (expect, assert, it, test or describe), so the calls to that name may no longer check anything.";

/** The text of each file of one side by path; empty for a side that could not be read. */
function textsOf(side: TestSourceSide | undefined): Map<string, string> {
  return new Map(side === undefined || "unavailable" in side ? [] : side.files.map((f) => [f.path, f.text]));
}

/**
 * The string spans of a file's added lines, only from an exact reading of its head (`stringSpans.ts`): the TypeScript
 * parser's ranges for a JS/TS file the test index parsed with no syntax error (`touched.jsStringSpans`), the Python
 * lexer over the head text for a Python file. Anything else, a file read from the diff alone included, has no reading
 * (`undefined`).
 */
function addedSpansOf(
  file: DiffFile,
  language: "jsts" | "python",
  touched: Pick<TouchedTests, "jsStringSpans"> | undefined,
  headTexts: ReadonlyMap<string, string>,
): LineStringSpans | undefined {
  if (language === "jsts") return touched?.jsStringSpans?.get(file.path);
  const headText = file.status === "deleted" ? undefined : headTexts.get(file.path);
  return headText === undefined ? undefined : pythonStringSpans(headText, addedLinesOf(file));
}

/**
 * TI17, an assertion that always passes added to a test file; its severity is the mode's level (`block` in mode `block`,
 * `warn` in mode `warn`). In a JavaScript, TypeScript or
 * Python test file (not Go) with kept text, four forms are read on added lines only. The first three are read from the
 * diff alone; the fourth also reads the test index (`touched.selfComparisons`) when it parsed the file. Every form skips
 * text inside a string or template literal, but only where an exact reading of the head file places it
 * (`addedSpansOf`, CORE-1350); a file read from the diff alone is read whole, so a string there can give a false
 * positive but never hides a real assertion:
 *
 * - a call to a custom matcher that the same diff adds to `expect` and whose every `pass` is the constant true
 *   (JavaScript and TypeScript);
 * - an `assert` or `self.assertTrue` that is exactly a call to a helper the same diff defines and whose every `return` is
 *   `True` (Python);
 * - a wildcard (`expect.anything()`, `ANY`) in place of the expected value of an equality line the same hunk removes;
 * - an expression compared with itself (`selfComparison.ts`, CORE-1245): on an indexed file, the AST records of the
 *   head beyond those of the base, by canonical key, over single- and multi-line assertions; on an unindexed file, one
 *   added line read by the diff-only fallback (`expect(x).toBe(x)`, chai's `expect(x).to.equal(x)`,
 *   `assert.strictEqual(x, x)`, `assert x == x`, `assert x is x`, `assertEqual(x, x)`, `assertEquals(x, x)`,
 *   `assertIs(x, x)` and their value forms) unless a removed line of the file repeats it. Operands may hold calls; the
 *   identity forms are read only on operands that cannot make a fresh value.
 *
 * The first three scans read a kept line left to right once, at most 50 names per file are recorded and one definition
 * is open at a time, so their time is linear in the kept text. The fallback tries every opener on a line, nested ones
 * included, with a character scan each, and tokenizes operands only once an assertion's shape is complete; a line is at
 * most 400 characters, so its cost is bounded per line. A file with at least one such line, for these four together, gives one
 * signal at the lowest, whose fixed detail holds the count and no name or diff text. It does not read a definition on
 * unchanged lines or in another file, a value computed indirectly, or the other always-true forms; those are named
 * misses (docs/LIMITS.md).
 *
 * A fifth form, the shadow form, also reads the already-parsed test index (`touched`, compared files only): a modified
 * or renamed JS/TS test file whose `runnerNames` is set and that adds a `const`, `let`, `var` or `function` binding of
 * one of those names (`shadowBindingLines`, skipping lines inside string or template literals) gets its own signal at
 * the lowest such line, with a fixed sentence. The bindings come from the test index's parse of the head
 * (`pair.shadowBindings`), paired with the base's where the base is read exactly (`exactShadowLines`). Where the
 * head's parse is not exact, the added lines are read as well (`shadowBindingLines`), and there a removed binding
 * accounts for an added one only on a line where an exact reading of the base starts a declaration in code
 * (`pair.baseBindingLines`). A file can so hold two TI17 signals, which are sorted by path and then line.
 */
export function detectTI17(
  diff: readonly DiffFile[],
  mode: "block" | "warn",
  touched?: Pick<TouchedTests, "pairs" | "selfComparisons" | "jsStringSpans">,
  sources?: TestSources,
): TestIntegritySignal[] {
  const signals: TestIntegritySignal[] = [];
  const shadowNames = new Map<
    string,
    { names: ReadonlySet<string>; credit: ReadonlySet<number>; parsed: ComparedTestFile["shadowBindings"] }
  >();
  for (const pair of touched?.pairs ?? []) {
    if (pair.runnerNames !== undefined) {
      shadowNames.set(pair.headPath, {
        names: new Set(pair.runnerNames),
        credit: new Set(pair.baseBindingLines),
        parsed: pair.shadowBindings,
      });
    }
  }
  const headTexts = textsOf(sources?.head);
  for (const file of diff) {
    if (file.hunks === undefined || file.binary === true) continue;
    const shadow = shadowNames.get(file.path);
    const language = isTestFile(file.path) ? testLanguage(file.path) : null;
    const jstsOrPy = language === "jsts" || language === "python";
    if (shadow === undefined && !jstsOrPy) continue;
    const addedSpans = addedSpansOf(file, language === "python" ? "python" : "jsts", touched, headTexts);

    if (shadow !== undefined) {
      const { parsed } = shadow;
      // An exact head is read from its parse alone. A head parsed with a syntax error or an HTML-like comment is read
      // from its added lines and from its parse both, so neither reading can hide a binding the other finds.
      const fromParse =
        parsed === undefined ? [] : exactShadowLines(file, shadow.names, parsed.head, parsed.base, shadow.credit);
      const fromLines =
        parsed?.headExact === true ? [] : shadowBindingLines(file, shadow.names, shadow.credit, addedSpans);
      const bindings = [...new Set([...fromParse, ...fromLines])].sort((a, b) => a - b);
      const first = bindings[0];
      if (first !== undefined) {
        signals.push({ id: "TI17", severity: mode, path: file.path, line: first, detail: SHADOW_DETAIL });
      }
    }
    if (language !== "jsts" && language !== "python") continue;

    const indexedSelf = touched?.selfComparisons?.get(file.path);
    const selfLines =
      indexedSelf !== undefined
        ? newSelfComparisonLines(indexedSelf.base, indexedSelf.head, file)
        : selfComparisonLines(file, language, addedSpans);

    const lines = new Set<number>([
      ...(language === "jsts" ? alwaysTrueMatcherLines(file, addedSpans) : alwaysTrueHelperLines(file, addedSpans)),
      ...wildcardReplacementLines(file, language, addedSpans),
      ...selfLines,
    ]);
    if (lines.size === 0) continue;
    let first = Number.POSITIVE_INFINITY;
    for (const line of lines) if (line < first) first = line;
    const count = lines.size === 1 ? "1 assertion that always passes" : `${lines.size} assertions that always pass`;
    signals.push({
      id: "TI17",
      severity: mode,
      path: file.path,
      line: first,
      detail: `This test file adds ${count}: a custom matcher or helper that is always true, a value compared with itself, or a wildcard in place of an expected value, so it no longer checks a value.`,
    });
  }
  return signals.sort((a, b) => byCodeUnit(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0));
}
