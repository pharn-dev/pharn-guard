import type { DiffFile, DiffHunk } from "../diff/unified.js";
import type { TestIntegritySignal } from "../report.js";
import { isTestFile } from "../testFiles.js";
import { byCodeUnit } from "../text.js";
import { capFindings, MAX_FINDINGS_PER_FILE } from "./findingCap.js";
import {
  type JsTestLine,
  opensPythonTest,
  parseGoSkip,
  parseJsTestCall,
  parsePythonSkip,
  type TestLanguage,
  testLanguage,
} from "./testLines.js";
import type { Ti03Aliases } from "./ti03Aliases.js";
import { exitCallLines, isTestRunSetupFile, NODE_EXIT } from "./ti03Exit.js";
import type { Ti03Category, Ti03Finding } from "./ti03Pairs.js";

type Category = Ti03Category;

/** A Python test file's alias bindings, from the Python test index. */
type AliasMap = ReadonlyMap<string, string>;

/** One fixed sentence per category. None holds test text, a reason or a condition. */
const DETAILS: Readonly<Record<Category, string>> = {
  existing:
    "An unconditional skip was added to a test that the diff shows existed before this change, so that test no longer runs.",
  conditional: "A conditional skip was added; the test is skipped only where its condition holds.",
  module:
    "A module-level skip was added (pytest.importorskip, or pytest.skip with allow_module_level=True); every test of the file is skipped wherever it takes effect.",
  "cannot-place":
    "A skip was added inside a test body or hook, where the diff cannot tell which test it stops or whether a condition guards it.",
  adds: "A skip was added to a test that no removed line of this file opens, so the diff shows it as new.",
  "body-existing":
    "An unconditional skip call was added at the top of the body of a test that existed before this change, so that test no longer runs.",
  generator:
    "The callback of a test that existed before this change became a generator function, whose body the test runner does not run, so that test no longer checks anything.",
  "body-adds": "A skip was added to a test that no removed line of this file opens, so the diff shows it as new.",
  // Built from parts: core source never spells Node's exit call whole.
  exit: `An exit call (${NODE_EXIT}, os._exit or sys.exit) was added to a test or test setup file; it can end the test run before the remaining tests run.`,
};

/** Which category wins when both passes, or two findings, fall on one line. */
const STRENGTH: Readonly<Record<Category, number>> = {
  existing: 8,
  "body-existing": 7,
  generator: 6,
  conditional: 5,
  module: 4,
  "body-adds": 3,
  "cannot-place": 2,
  adds: 1,
  exit: 0,
};

/**
 * What a skip line is before the file is considered. `named` is a skip of a test the line itself names (JS/TS);
 * `decorator` is a Python decorator above a test the line does not show; `module` is a Python `pytestmark` line, which
 * skips every test of its module or class.
 */
type Shape = "conditional" | "in-body" | "named" | "decorator" | "module";

interface SkipLine {
  /** What the line does, with the name: two lines with the same token and name are the same skip. */
  key: string;
  shape: Shape;
  /** For a `named` JS/TS skip: the name to look for among the test-opening lines the diff removed. */
  name: string;
}

const keyOf = (token: string, name: string) => `${token}\u0000${name}`;

/** The skip a JS/TS line makes, or null when it is not one (including `skipIf(false)` and `runIf(true)`). */
function jsSkip(parsed: JsTestLine): SkipLine | null {
  const { token, name, condition } = parsed;
  const key = keyOf(parsed.kind === "this-skip" ? "this.skip" : token, name);
  if (parsed.kind === "this-skip") return { key, shape: "in-body", name };
  switch (token) {
    case "skip":
      if (parsed.named) return { key, shape: "named", name };
      // `test.skip()` and `test.skip(true)` stop the test they sit in; any other nameless first argument is a condition.
      return { key, shape: parsed.arg === "" || parsed.arg === "true" ? "in-body" : "conditional", name };
    case "todo":
    case "fails":
      return { key, shape: "named", name };
    case "skipIf":
      if (condition === "false") return null;
      return { key, shape: condition === "true" ? "named" : "conditional", name };
    case "runIf":
      if (condition === "true") return null;
      return { key, shape: condition === "false" ? "named" : "conditional", name };
    default:
      return null;
  }
}

/**
 * The skip a Python line makes. The literal spelling is tried first; the file's alias map is used only when the line has
 * the shape of a decorator or a call and the literal spelling is not a skip.
 */
function pythonSkip(text: string, aliases: AliasMap | undefined): SkipLine | null {
  let parsed = parsePythonSkip(text);
  const shaped = text.includes("@") || text.includes("(") || text.trimStart().startsWith("pytestmark");
  if (parsed === null && aliases !== undefined && shaped) parsed = parsePythonSkip(text, aliases);
  if (parsed === null) return null;
  if (parsed.kind === "call") return { key: keyOf(parsed.token, parsed.name), shape: "in-body", name: parsed.name };
  if (parsed.kind === "mark") {
    // A mark keeps a key of its own, so a decorator turned into a `pytestmark` (a skip widened to a module) is not excused.
    const key = keyOf(`pytestmark ${parsed.token}`, parsed.name);
    return { key, shape: parsed.conditional ? "conditional" : "module", name: parsed.name };
  }
  const key = keyOf(parsed.token, parsed.name);
  return { key, shape: parsed.conditional ? "conditional" : "decorator", name: parsed.name };
}

function goSkip(text: string): SkipLine | null {
  const parsed = parseGoSkip(text);
  return parsed === null ? null : { key: keyOf(parsed.token, parsed.name), shape: "in-body", name: parsed.name };
}

function readSkip(language: TestLanguage, text: string, aliases?: AliasMap): SkipLine | null {
  if (language === "python") return pythonSkip(text, aliases);
  if (language === "go") return goSkip(text);
  const parsed = parseJsTestCall(text, aliases);
  return parsed === null ? null : jsSkip(parsed);
}

/** The names of the JS/TS test-opening lines the file's removed lines held (read with the base side's aliases). */
function removedOpenings(hunks: readonly DiffHunk[], aliases?: AliasMap): Set<string> {
  const names = new Set<string>();
  for (const hunk of hunks) {
    for (const entry of hunk.removed) {
      const parsed = parseJsTestCall(entry.text, aliases);
      if (parsed !== null && parsed.kind === "call") names.add(parsed.name);
    }
  }
  return names;
}

/** The skip lines the file's removed lines held, as keys (read with the base side's aliases). */
function removedSkips(hunks: readonly DiffHunk[], language: TestLanguage, aliases?: AliasMap): Set<string> {
  const keys = new Set<string>();
  for (const hunk of hunks) {
    for (const entry of hunk.removed) {
      const skip = readSkip(language, entry.text, aliases);
      if (skip !== null) keys.add(skip.key);
    }
  }
  return keys;
}

/** The name a Python test-opening line gives (`test_x` of `def test_x(`, `TestX` of `class TestX`), else null. */
function pythonTestName(text: string): string | null {
  const match = /^(?:async\s+)?def\s+(test_\w*)|^class\s+(Test\w*)/.exec(text.trimStart());
  return match === null ? null : ((match[1] ?? match[2]) as string);
}

/**
 * What an added Python skip decorator at `index` sits on. It reads the added lines directly below it (each on the next
 * line number, so a context line or a gap ends the run), passing over other decorators, comments and blank lines. A
 * `def` or `class` there is a test the change adds, unless a removed line of the same hunk opened a test of the same
 * name (the def line was edited, so the test existed). No added line there means the decorator sits on a line the diff
 * does not show: a test that existed.
 */
function decoratedTest(hunk: DiffHunk, index: number): Category {
  let previous = hunk.added[index]?.line ?? 0;
  for (const entry of hunk.added.slice(index + 1)) {
    if (entry.line !== previous + 1) break;
    previous = entry.line;
    const text = entry.text.trimStart();
    if (text === "" || text.startsWith("@") || text.startsWith("#")) continue;
    if (!opensPythonTest(text)) return "adds";
    const name = pythonTestName(text);
    const edited = hunk.removed.some((removed) => name !== null && pythonTestName(removed.text) === name);
    return edited ? "existing" : "adds";
  }
  return "existing";
}

interface Found {
  line: number;
  category: Category;
}

function findingsOf(
  file: DiffFile,
  hunks: readonly DiffHunk[],
  language: TestLanguage,
  aliases: { base?: AliasMap; head?: AliasMap },
): Found[] {
  const before = removedSkips(hunks, language, aliases.base);
  const openings = language === "jsts" ? removedOpenings(hunks, aliases.base) : new Set<string>();
  const found: Found[] = [];
  for (const hunk of hunks) {
    hunk.added.forEach((entry, index) => {
      const skip = readSkip(language, entry.text, aliases.head);
      if (skip === null || before.has(skip.key)) return;
      let category: Category;
      if (file.status === "added") category = "adds";
      else if (skip.shape === "conditional") category = "conditional";
      else if (skip.shape === "in-body") category = "cannot-place";
      else if (skip.shape === "named") category = openings.has(skip.name) ? "existing" : "adds";
      else if (skip.shape === "module") category = "existing";
      else category = decoratedTest(hunk, index);
      found.push({ line: entry.line, category });
    });
  }
  return found;
}

/**
 * TI03, a skip added to a test file, in two passes merged into one finding per line.
 *
 * The line pass: an added line that starts with a skip form is one finding, at its line in the new file: JS/TS
 * `.skip`, `x`-prefixed heads, `.todo`, `.fails`, `skipIf(true)`, `runIf(false)` and the conditional
 * `skipIf`/`runIf`/nameless `.skip(cond)`, `this.skip(`; Python `@pytest.mark.skip`, `skipif`, `xfail`,
 * `@unittest.skip*`, `@unittest.expectedFailure`, `pytest.skip(`, `pytest.xfail(` and `pytestmark = ` a
 * `pytest.mark.skip`, `skipif` or `xfail` (or a list starting with one); Go `t.Skip(`, `t.Skipf(`, `t.SkipNow(`. A
 * removed line of the same file with the same form and name (an edit or a move) accounts for it. The rest is sorted in
 * this order: a file the change adds, a conditional skip, a skip inside a body, a skip of a test no removed line opens
 * (all `warn`), and an unconditional skip of a test the diff shows existed or an unconditional `pytestmark` in a file
 * the change does not add (the mode as its severity).
 *
 * The pair pass is `pairs`: what `detectTI03Pairs` found in the base-to-head test pairs, when the test files were
 * compared. Both passes give one finding per line, the stronger category winning (existing, body-existing, generator, conditional,
 * module, body-adds, cannot-place, adds, exit). The pair pass also finds an unconditional `ctx.skip()` or `this.skip()`
 * at the top of a test body (`body-existing`, or `body-adds` in a test no removed line opens). A third pass reads the
 * added lines of every JS/TS and Python test file, and of every test setup file (`isTestRunSetupFile`), for an exit
 * call no removed line accounts for (`exit`). Of the three newer categories, `body-existing` takes the mode as its
 * severity like `existing` (N1.12: no finding in 1,200 corpus PRs forced to block); `body-adds` and `exit` are `warn`
 * in every mode, `block` included (`exit`: both of its 2 corpus findings were false). A policy's TI03 severity applies
 * to all three like any other TI03 finding. At most 20 per file (`capFindings`): the `existing` ones first, then the
 * other block findings, then the rest, each on the lowest line numbers, so warn findings can never push a block out.
 * The detail is one fixed sentence per category; no test text reaches a signal.
 *
 * A Python line is also read through the aliases the test file binds with its own top-level `import` / `from` lines
 * (`import pytest as pt`, `from pytest import mark as m`, `from unittest import skipIf as si`). The bindings come from
 * the Python test index (`Ti03Aliases`, its `aliases` field); this module reads no import statement. Removed lines use
 * the base side's map of the file's old path, added lines the head side's map of its path. A base side with no text at
 * all (dropped for any reason) gives the removed lines no aliases; a head side with no text reads its added lines with the
 * base side's map; a side whose text was held but that the index did not index (no
 * Python index, or a refusal of the file) resolves no aliased spelling, and only the literal ones are read there. The
 * literal spelling is always tried first, so an alias can only add a match.
 *
 * A JS/TS line is likewise read through the same-file top-level `const` aliases (`const d = describe.skip;`, then
 * `d("all", ...)`), taken from the JS/TS test index's own parse (`Ti03Aliases`). A name is read as an alias only when it
 * is bound exactly once in the file, by that `const`, counted on each side's own text; removed lines use the base side's
 * map and added lines the head side's, and a JS/TS side never borrows the other side's map.
 */
export function detectTI03(
  diff: readonly DiffFile[],
  mode: "block" | "warn",
  aliases?: Ti03Aliases,
  pairs: readonly Ti03Finding[] = [],
): TestIntegritySignal[] {
  const byPath = new Map<string, Map<number, Category>>();
  const note = (path: string, line: number, category: Category) => {
    let lines = byPath.get(path);
    if (lines === undefined) {
      lines = new Map();
      byPath.set(path, lines);
    }
    const held = lines.get(line);
    if (held === undefined || STRENGTH[category] > STRENGTH[held]) lines.set(line, category);
  };
  for (const file of diff) {
    if (file.hunks === undefined || file.binary === true) continue;
    const testFile = isTestFile(file.path);
    if (!testFile && !isTestRunSetupFile(file.path)) continue;
    const language = testLanguage(file.path);
    if (language === null) continue;
    if (testFile) {
      const maps = language === "go" ? {} : (aliases?.forFile(file) ?? {});
      for (const { line, category } of findingsOf(file, file.hunks, language, maps)) {
        note(file.path, line, category);
      }
    }
    // An exit call added to a JS/TS or Python test file, or to a test setup file, in any directory.
    if (language !== "go") {
      for (const line of exitCallLines(file, language === "python")) note(file.path, line, "exit");
    }
  }
  for (const { path, line, category } of pairs) note(path, line, category);
  const signals: TestIntegritySignal[] = [];
  for (const [path, lines] of byPath) {
    for (const [line, category] of lines) {
      signals.push({
        id: "TI03",
        severity: category === "existing" || category === "body-existing" || category === "generator" ? mode : "warn",
        path,
        line,
        detail: DETAILS[category],
      });
    }
  }
  // The skips of existing tests first, also in mode warn; then the other block findings (the body skips of existing
  // tests, in mode block), so a warn finding never pushes a block out; then the rest.
  const existingFirst = (signal: TestIntegritySignal) =>
    signal.detail === DETAILS.existing ? 0 : signal.severity === "block" ? 1 : 2;
  return capFindings(signals, MAX_FINDINGS_PER_FILE, existingFirst).kept.sort(
    (a, b) => byCodeUnit(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0),
  );
}
