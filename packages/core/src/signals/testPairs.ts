import { type DiffFile, type DiffLineText, MAX_KEPT_LINE_CHARS } from "../diff/unified.js";
import type { TestIndexUnavailable } from "../report.js";
import { type SourceLanguage, sourceLanguage } from "../sourceLanguage.js";
import { isTestFile } from "../testFiles.js";
import type { FocusRecord } from "../testIndex/focus.js";
import { indexTestFileWithImports } from "../testIndex/indexTestFile.js";
import type { PythonTestIndex } from "../testIndex/pythonSides.js";
import type { PythonIndexFile } from "../testIndex/pythonTypes.js";
import type { RunnerBinding } from "../testIndex/runnerBindings.js";
import type { RunnerNames } from "../testIndex/runnerNames.js";
import type { SelfComparisonRecord } from "../testIndex/selfComparison.js";
import type { TestBlock, TestIndexResult, TestModuleMock } from "../testIndex/types.js";
import {
  BINARY_DIFF_REASON,
  changeMadeUnreadable,
  PYTHON_FILE_REFUSAL_REASONS,
  pythonHeadFailsClosed,
  sourcesDropFailsClosed,
} from "../testIntegrityUnreadable.js";
import type { TestSourceSide, TestSources } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { type LineStringSpans, projectRangesToLines } from "./stringSpans.js";

/** The language of a test file the base-and-head signals read. */
export type TestLanguage = SourceLanguage;

/** The language of a path by its extension (case-sensitive), or null: Go and every other extension are not read. */
export const languageOf: (path: string) => TestLanguage | null = sourceLanguage;

/**
 * A test file present on both sides: the tests (kind `test` only) at its base path and at its head path, and the module
 * mocks the file holds on each side.
 */
export interface ComparedTestFile {
  basePath: string;
  headPath: string;
  base: TestBlock[];
  head: TestBlock[];
  baseMocks: TestModuleMock[];
  headMocks: TestModuleMock[];
  /** The describe blocks (kind `describe`) at the base path and at the head path, for TI03's pair pass. */
  baseGroups?: TestBlock[];
  headGroups?: TestBlock[];
  /**
   * For the tests-exercise check: the module specifiers a JavaScript or TypeScript file loads at head
   * (`indexTestFileWithImports`), or the module names a Python file imports at head (the Python index's `imports`, empty
   * when it has none).
   */
  headImports?: string[];
  /**
   * JavaScript and TypeScript pairs only, absent when empty: the sorted union of the runner names (a subset of `expect`,
   * `assert`, `it`, `test` and `describe`) the base imports from a test runner or calls as globals and the head imports
   * from a test runner. TI17's shadow form reads it.
   */
  runnerNames?: string[];
  /**
   * JavaScript and TypeScript pairs only, absent when empty: the removed lines of the file (base line numbers, sorted)
   * whose text the base holds as is and on which, after spaces and tabs, a `const`, `let` or `var` declaration list or
   * a function declaration starts in code, by an exact reading of the base (`exactDeclarationStarts`). Only these
   * removed lines may account for an added binding in TI17's shadow form, so a line inside a string, a template, a
   * comment or a regular expression at the base never excuses a real binding. A base with no exact reading has none.
   */
  baseBindingLines?: number[];
  /**
   * JavaScript and TypeScript pairs with `runnerNames`: the bindings of those names in the whole head file by the test
   * index's parse (`RunnerBinding`); `headExact` when that parse is an exact reading (no syntax error and no `<!--` or
   * `-->` in the file); and `base`, the same for the whole base file, only when the base is read exactly. TI17's shadow
   * form reads these instead of the diff's lines where `headExact` holds, and as well as them where it does not.
   */
  shadowBindings?: { head: RunnerBinding[]; headExact: boolean; base?: RunnerBinding[] };
}

/** A test file the change adds: the tests and the module mocks it holds at head. */
export interface AddedTestFile {
  headPath: string;
  head: TestBlock[];
  headMocks: TestModuleMock[];
  /** The describe blocks (kind `describe`) it holds at head, for TI03's pair pass. */
  headGroups?: TestBlock[];
  /** The module specifiers a JavaScript or TypeScript file loads at head, or the module names a Python file imports. */
  headImports?: string[];
}

/**
 * A compared file that could not be compared, or an added file whose tests could not be read, and why: a drop reason,
 * `missing`, or a refusal or Python reason.
 */
export interface UncomparedTestFile {
  path: string;
  reason: string;
  /**
   * Set on a compared file whose head side failed for a reason of `HEAD_UNREADABLE_ERROR_REASONS` while its base side
   * indexed or was dropped as `over-file-cap`: the change made the file unreadable to this check. In mode `block` it
   * makes the `TEST_INTEGRITY_INDEX_UNAVAILABLE` message an error. Never set on an added file, and never in the report.
   */
  changeMadeUnreadable?: true;
  /**
   * Set on a compared file when `sourcesDropFailsClosed` or (a `.py` file) `pythonHeadFailsClosed` holds, and on an
   * added `.py` file when `pythonHeadFailsClosed` holds (`testIntegrityUnreadable.ts`). In mode `block` it makes the
   * `TEST_INTEGRITY_INDEX_UNAVAILABLE` message an error. Unlike `changeMadeUnreadable` it never routes a `binary` entry
   * into the binary sentence, and it is never in the report.
   */
  failsClosed?: true;
}

export interface TouchedTests {
  /** Sorted by base path, then head path. */
  pairs: ComparedTestFile[];
  /** Sorted by head path. */
  added: AddedTestFile[];
  /** Sorted by path. */
  unavailable: UncomparedTestFile[];
  /**
   * CORE-356: the compared `.py` files in `unavailable` whose head side indexed while the base side could not be read as
   * a base: the base text was held and the Python index refused it (`PYTHON_FILE_REFUSAL_REASONS`), or the sources
   * dropped the base as `missing`. Sorted by head path, each with the head's tests, mocks and describe blocks. Only
   * TI03's pair pass reads it, judging every head test against a base with no skip. Absent when empty.
   */
  headOnly?: AddedTestFile[];
  /**
   * The added test files whose head side could not be indexed (dropped, missing, refused by the test index, or no
   * Python index), sorted by path. They are in no other list, so nothing that reads `added` checks their tests; the
   * report names them. Empty when `notRun` is set, and when the head side of the sources is unavailable: then no file
   * has text, the CLI and the Action log why, and an added file cannot hide a weakened existing test.
   */
  unreadAdded: UncomparedTestFile[];
  /** Why no file was compared (a side of the sources is unavailable and a compared file exists), else null. */
  notRun: string | null;
  /** The sorted languages of every file a parser accepted on either side. */
  languages: TestLanguage[];
  /**
   * The same-file top-level `const` aliases (name to spelling, `const d = describe.skip`) of each JS/TS side the test index
   * parsed, by the side's own path (the old path on the base side). Only TI03 and TI04 read it. Absent when no side had
   * one, and never in the report.
   */
  jsAliases?: {
    base: ReadonlyMap<string, ReadonlyMap<string, string>>;
    head: ReadonlyMap<string, ReadonlyMap<string, string>>;
  };
  /**
   * The focusing calls (`it.only(`, `fit(`, …) of the JS/TS test files whose focus the test index can decide, by head path:
   * a compared file indexed on both sides (base and head lists), or an added file indexed at head (an empty base list). A
   * file with a side that was refused, dropped or missing, an added file whose head is unreadable, and every file of a run
   * with no comparison (`notRun`) have no entry. Only TI04 reads it, and a file without an entry keeps TI04's line reader.
   * Absent when empty, and never in the report.
   */
  jsFocus?: ReadonlyMap<string, { base: readonly FocusRecord[]; head: readonly FocusRecord[] }>;
  /**
   * The self-comparison assertions (`expect(E).toBe(E)`, `assert.strictEqual(E, E)`, `assert f(x) == f(x)`, …) of the
   * JS/TS and Python test files whose index is known, by head path: a compared file indexed on both sides (base and
   * head lists), or an added file indexed at head (an empty base list). A file with a side that was refused, dropped or
   * missing, an added file whose head is unreadable, and every file of a run with no comparison (`notRun`) have no
   * entry. Only TI17 reads it, and a file without an entry keeps TI17's line reader. Absent when empty, and never in
   * the report.
   */
  selfComparisons?: ReadonlyMap<
    string,
    { base: readonly SelfComparisonRecord[]; head: readonly SelfComparisonRecord[] }
  >;
  /**
   * The string and template-literal column spans on the added lines of each JS/TS test file parsed at head with no
   * syntax error, by head path (the parser's `verbatim` ranges, kept only on a line whose head text is its kept diff
   * text); a file with an entry, even an empty one, was read exactly. Only TI17 reads it; absent when empty, and never
   * in the report.
   */
  jsStringSpans?: ReadonlyMap<string, LineStringSpans>;
}

type SideIndex =
  | {
      ok: true;
      tests: TestBlock[];
      groups: TestBlock[];
      mocks: TestModuleMock[];
      imports: string[] | undefined;
      /** The runner names of a parsed JS/TS file; undefined for Python and for a refused side. */
      runner: RunnerNames | undefined;
      /** The alias map of a parsed JS/TS file that has one; undefined for Python, a refused side and no alias. */
      aliases: ReadonlyMap<string, string> | undefined;
      /** The focusing calls of a parsed JS/TS file; undefined for Python and for a refused side. */
      focus: readonly FocusRecord[] | undefined;
      /** The self-comparison assertions of a parsed JS/TS or Python file. */
      selfComparisons: readonly SelfComparisonRecord[];
      /** `exactDeclarationStarts` of a parsed JS/TS file read exactly; undefined otherwise (Python, or no exact reading). */
      declarationStarts: ReadonlySet<number> | undefined;
      /** The runner-name bindings of a parsed JS/TS file and whether its parse is exact; undefined for Python. */
      runnerBindings: { bindings: readonly RunnerBinding[]; exact: boolean } | undefined;
    }
  | { ok: false; reason: string; hadText: boolean; fromPythonIndex: boolean };

interface SideLookup {
  texts: Map<string, string>;
  dropped: Map<string, string>;
}

function lookupOf(side: TestSourceSide): SideLookup {
  const texts = new Map<string, string>();
  const dropped = new Map<string, string>();
  if (!("unavailable" in side)) {
    for (const file of side.files) texts.set(file.path, file.text);
    for (const drop of side.dropped) dropped.set(drop.path, drop.reason);
  }
  return { texts, dropped };
}

function testsOf(
  result: TestIndexResult,
  imports: string[] | undefined,
  runner: RunnerNames | undefined,
  aliases: ReadonlyMap<string, string> | undefined,
  focus: readonly FocusRecord[] | undefined,
  selfComparisons: readonly SelfComparisonRecord[],
  declarationStarts: ReadonlySet<number> | undefined,
  runnerBindings: { bindings: readonly RunnerBinding[]; exact: boolean } | undefined,
): SideIndex {
  return result.parsed
    ? {
        ok: true,
        tests: result.tests.filter((block) => block.kind === "test"),
        groups: result.tests.filter((block) => block.kind === "describe"),
        mocks: result.mocks,
        imports,
        runner,
        aliases,
        focus,
        selfComparisons,
        declarationStarts,
        runnerBindings,
      }
    : { ok: false, reason: result.reason, hadText: true, fromPythonIndex: false };
}

/** The Python index files of each side by path. */
interface PythonLookup {
  unavailable: string | null;
  base: Map<string, PythonIndexFile>;
  head: Map<string, PythonIndexFile>;
}

function pythonLookupOf(index: PythonTestIndex | undefined): PythonLookup {
  const mapOf = (files: readonly PythonIndexFile[]) => new Map(files.map((file) => [file.path, file]));
  if (index === undefined) return { unavailable: "python-not-found", base: new Map(), head: new Map() };
  if (!index.available) return { unavailable: index.reason, base: new Map(), head: new Map() };
  return { unavailable: null, base: mapOf(index.base), head: mapOf(index.head) };
}

interface ComparedEntry {
  basePath: string;
  headPath: string;
  language: TestLanguage;
}

/**
 * The compared set and the added set of a diff. A compared file is a diff entry that is `modified`, or `renamed` with a
 * test-file path on both sides, whose new path is a test file with a JavaScript, TypeScript or `.py` extension; an
 * added file is an `added` entry that is such a test file, or a `renamed` entry whose new path is such a test file and
 * whose old path is not a test file (the pull request brings a test file into the test paths, read at HEAD only).
 */
function touchedTestEntries(diff: readonly DiffFile[]): {
  compared: Map<string, ComparedEntry>;
  added: Map<string, TestLanguage>;
} {
  const compared = new Map<string, ComparedEntry>();
  const added = new Map<string, TestLanguage>();
  for (const file of diff) {
    const language = languageOf(file.path);
    if (language === null || !isTestFile(file.path)) continue;
    if (file.status === "modified" || (file.status === "renamed" && isTestFile(file.oldPath))) {
      compared.set(`${file.oldPath}\0${file.path}`, { basePath: file.oldPath, headPath: file.path, language });
    } else if (file.status === "added" || file.status === "renamed") {
      added.set(file.path, language);
    }
  }
  return { compared, added };
}

/**
 * The touched test files whose diff entry git shows as binary (CORE-50, CORE-1347), by the same compared and added sets
 * the index uses: a modified entry (or a renamed one with a test-file path on both sides) or an added entry (or a
 * renamed one from a non-test path) whose new path is a test file with a JS/TS or `.py` extension. A modified one is a
 * change made unreadable whatever the merge base held (`BINARY_DIFF_REASON`): it carries `changeMadeUnreadable`. An
 * added one carries `failsClosed` so block mode fails closed when diff-based signals (TI04, TI17) cannot read it. Each
 * list is sorted by path. It reads no test source, so it holds with no sources at all.
 */
export function binaryTouchedTestFiles(diff: readonly DiffFile[]): {
  modified: UncomparedTestFile[];
  added: UncomparedTestFile[];
} {
  const { compared, added: addedPaths } = touchedTestEntries(diff);
  const modified: UncomparedTestFile[] = [];
  const added: UncomparedTestFile[] = [];
  for (const file of diff) {
    if (file.binary !== true) continue;
    if (compared.has(`${file.oldPath}\0${file.path}`)) {
      modified.push({ path: file.path, reason: BINARY_DIFF_REASON, changeMadeUnreadable: true });
    } else if (addedPaths.has(file.path)) {
      added.push({ path: file.path, reason: BINARY_DIFF_REASON, failsClosed: true });
    }
  }
  const byPath = (a: UncomparedTestFile, b: UncomparedTestFile) => byCodeUnit(a.path, b.path);
  return { modified: modified.sort(byPath), added: added.sort(byPath) };
}

interface MergeableEntry {
  path: string;
  reason: string;
  changeMadeUnreadable?: boolean;
  failsClosed?: boolean;
}

/**
 * Merges the entries of a list that have the same path and reason into one, OR-ing `changeMadeUnreadable` and
 * `failsClosed`; sorted by path.
 */
function mergeEntries(existing: readonly MergeableEntry[], extra: readonly MergeableEntry[]): MergeableEntry[] {
  const merged = new Map<string, MergeableEntry>();
  for (const entry of [...existing, ...extra]) {
    const key = `${entry.path}\0${entry.reason}`;
    const before = merged.get(key);
    const unreadable = before?.changeMadeUnreadable === true || entry.changeMadeUnreadable === true;
    const closed = before?.failsClosed === true || entry.failsClosed === true;
    merged.set(key, {
      path: entry.path,
      reason: entry.reason,
      ...(unreadable ? { changeMadeUnreadable: true as const } : {}),
      ...(closed ? { failsClosed: true as const } : {}),
    });
  }
  return [...merged.values()].sort((a, b) => byCodeUnit(a.path, b.path) || byCodeUnit(a.reason, b.reason));
}

/**
 * Adds the binary touched test files (`binaryTouchedTestFiles`) to what the index could not read: its `files` and `added`
 * lists. Each list is keyed by path plus reason; when the index and the diff both give an entry with the same path and
 * reason they become one entry whose `changeMadeUnreadable` and `failsClosed` are the OR of the two, so the flagged
 * entry wins and an unflagged index entry never hides the diff's block error. An index entry for the same path with another reason stays.
 * The `{ notRun }` form is returned unchanged: it is already the whole-run error and cannot carry files. Undefined when
 * there is nothing to say.
 */
export function withBinaryTestFiles(
  unavailable: TestIndexUnavailable | undefined,
  binary: { modified: readonly UncomparedTestFile[]; added: readonly UncomparedTestFile[] },
): TestIndexUnavailable | undefined {
  if (unavailable !== undefined && "notRun" in unavailable) return unavailable;
  if (binary.modified.length === 0 && binary.added.length === 0) return unavailable;
  const files = mergeEntries(unavailable?.files ?? [], binary.modified);
  const added = mergeEntries(unavailable?.added ?? [], binary.added);
  return { files, ...(added.length > 0 ? { added } : {}) };
}

/**
 * The paths of the compared set (the test files the change modifies, see `indexTouchedTestFiles`): the old paths, read at
 * the merge base, and the new paths, read at HEAD, each de-duplicated and in code-unit order. The sources reader plans
 * these first so that other files cannot use up the file cap ahead of them.
 */
export function modifiedTestSourcePaths(diff: readonly DiffFile[]): { base: string[]; head: string[] } {
  const base = new Set<string>();
  const head = new Set<string>();
  for (const entry of touchedTestEntries(diff).compared.values()) {
    base.add(entry.basePath);
    head.add(entry.headPath);
  }
  return { base: [...base].sort(byCodeUnit), head: [...head].sort(byCodeUnit) };
}

/**
 * Whether no Python interpreter stops the comparison: `python` is given and says `python-not-found`, and the compared
 * set holds a `.py` file. An absent index is not that answer: it means no `.py` text was read, or the caller passed no
 * index, never that `python3` is missing.
 */
export function pythonNotFoundStopsComparison(diff: readonly DiffFile[], python: PythonTestIndex | undefined): boolean {
  if (python === undefined || python.available || python.reason !== "python-not-found") return false;
  for (const entry of touchedTestEntries(diff).compared.values()) {
    if (entry.language === "py") return true;
  }
  return false;
}

/**
 * Whether a JS/TS test file holds `<!--` or `-->` anywhere: Node reads them as the start of a comment in a script
 * (ECMAScript Annex B), for a `.js` or `.cjs` file and for a `.ts` or `.cts` file it runs with its types stripped as
 * well, while TypeScript's parser does not, so its string ranges and declaration starts would not be what runs
 * (CORE-1350).
 */
function holdsHtmlLikeComment(text: string): boolean {
  return text.includes("<!--") || text.includes("-->");
}

/**
 * The declaration starts (`WalkResult.declarationStarts`) of a JS/TS file whose parse is an exact reading of what runs:
 * parsed with no syntax error (TypeScript's error recovery guesses) and with no HTML-like comment
 * (`holdsHtmlLikeComment`). Undefined for any other file, so a caller that needs an exact reading gets none.
 */
function exactDeclarationStarts(
  result: TestIndexResult,
  text: string,
  starts: readonly number[] | undefined,
): ReadonlySet<number> | undefined {
  return isExactReading(result, text) && starts !== undefined ? new Set(starts) : undefined;
}

/**
 * Whether a JS/TS file's parse is an exact reading of what runs: parsed with no syntax error (TypeScript's error
 * recovery guesses) and with no HTML-like comment (`holdsHtmlLikeComment`).
 */
function isExactReading(result: TestIndexResult, text: string): boolean {
  return result.parsed && result.syntaxErrors === 0 && !holdsHtmlLikeComment(text);
}

/** The bindings of `names` among `bindings`, in their order. */
function bindingsOf(bindings: readonly RunnerBinding[], names: readonly string[]): RunnerBinding[] {
  return bindings.filter((binding) => names.includes(binding.name));
}

/**
 * The removed lines (`ComparedTestFile.baseBindingLines`) on which a declaration starts in the base text, by git's line
 * numbering (lines end at `\n`): the base line, less one trailing carriage return and cut as the diff reader cuts a kept
 * line (`MAX_KEPT_LINE_CHARS`), must be the removed line's kept text, and the offset after its leading spaces and tabs
 * must be in `starts`. One pass over the base text; sorted by line.
 */
function bindingLinesOf(text: string, removed: readonly DiffLineText[], starts: ReadonlySet<number>): number[] {
  if (removed.length === 0 || starts.size === 0) return [];
  const lineStarts: number[] = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lineStarts.push(at + 1);
  const lines = new Set<number>();
  for (const entry of removed) {
    const start = lineStarts[entry.line - 1];
    if (start === undefined || start >= text.length) continue;
    const next = lineStarts[entry.line];
    let end = next === undefined ? text.length : next - 1;
    if (end > start && text[end - 1] === "\r") end--;
    if (text.slice(start, Math.min(end, start + MAX_KEPT_LINE_CHARS)) !== entry.text) continue;
    let ink = start;
    while (ink < end && (text[ink] === " " || text[ink] === "\t")) ink++;
    if (starts.has(ink)) lines.add(entry.line);
  }
  return [...lines].sort((a, b) => a - b);
}

/**
 * `ComparedTestFile.shadowBindings` of a pair, as a spread: empty when the head was not parsed as JS/TS or the pair has
 * no runner names. The base's bindings only from an exact reading of it: a base with none credits nothing.
 */
function shadowBindingsOf(
  base: { bindings: readonly RunnerBinding[]; exact: boolean } | undefined,
  head: { bindings: readonly RunnerBinding[]; exact: boolean } | undefined,
  names: readonly string[],
): { shadowBindings?: { head: RunnerBinding[]; headExact: boolean; base?: RunnerBinding[] } } {
  if (head === undefined || names.length === 0) return {};
  return {
    shadowBindings: {
      head: bindingsOf(head.bindings, names),
      headExact: head.exact,
      ...(base?.exact === true ? { base: bindingsOf(base.bindings, names) } : {}),
    },
  };
}

/**
 * Indexes the test files the diff touches at the merge base and at HEAD, for the base-and-head signals.
 *
 * A compared file is a diff entry that is `modified`, or `renamed` with a test-file path on both sides, whose new path
 * has a JavaScript or TypeScript extension or ends in `.py`; it is read at its old path on the base side and its new
 * path on the head side. An added test file of those languages is indexed on the head side only; one that does not
 * index goes to `unreadAdded` with its reason, so it is reported, not dropped. A deleted file is not indexed (TI01 owns
 * it). JavaScript and TypeScript text goes to `indexTestFileWithImports`, which also gives the head side's
 * `headImports`; Python results, and a Python file's `headImports`, come from `python`. When a side of the
 * sources is unavailable and a compared file exists, nothing is indexed and `notRun` says why; when `python` says
 * `python-not-found` and a compared `.py` file exists, `notRun` is `python-not-found` (a sources reason wins); when the
 * head side is unavailable and no compared file exists, nothing is indexed or named. A compared file whose head side
 * fails for a reason of `HEAD_UNREADABLE_ERROR_REASONS` while its base side indexed (or was dropped as `over-file-cap`)
 * carries `changeMadeUnreadable` in `unavailable`. A `renamed` entry whose new path is a test file and whose old path is
 * not one is an added file: it is indexed at HEAD only. A compared `.py` file whose head indexed while its base was
 * refused by the Python index (text held) or dropped as `missing` is also listed in `headOnly` (CORE-356), for TI03's
 * pair pass to judge against a base with no skip. A file that is not compared carries `failsClosed` when
 * `sourcesDropFailsClosed` holds (every language) or, for a `.py` file, when `pythonHeadFailsClosed` holds; an added `.py`
 * file in `unreadAdded` carries it when `pythonHeadFailsClosed` holds (`testIntegrityUnreadable.ts`).
 */
export function indexTouchedTestFiles(
  diff: readonly DiffFile[],
  sources: TestSources,
  python: PythonTestIndex | undefined,
): TouchedTests {
  const { compared: comparedPaths, added: addedPaths } = touchedTestEntries(diff);
  /** The removed lines of each compared file with kept text, by `oldPath` and `path`. */
  const removedByPair = new Map<string, DiffLineText[]>();
  for (const file of diff) {
    if (file.hunks === undefined || file.binary === true) continue;
    const key = `${file.oldPath}\0${file.path}`;
    if (!comparedPaths.has(key)) continue;
    removedByPair.set(
      key,
      file.hunks.flatMap((hunk) => hunk.removed),
    );
  }

  if (comparedPaths.size > 0) {
    const why = [
      ...new Set([sources.base, sources.head].flatMap((side) => ("unavailable" in side ? [side.unavailable] : []))),
    ];
    if (why.length > 0) {
      return { pairs: [], added: [], unavailable: [], unreadAdded: [], notRun: why.join("; "), languages: [] };
    }
    if (pythonNotFoundStopsComparison(diff, python)) {
      return { pairs: [], added: [], unavailable: [], unreadAdded: [], notRun: "python-not-found", languages: [] };
    }
  } else if ("unavailable" in sources.head) {
    return { pairs: [], added: [], unavailable: [], unreadAdded: [], notRun: null, languages: [] };
  }

  const baseSide = lookupOf(sources.base);
  const headSide = lookupOf(sources.head);
  const pythonSide = pythonLookupOf(python);
  const languages = new Set<TestLanguage>();
  const jsAliases = {
    base: new Map<string, ReadonlyMap<string, string>>(),
    head: new Map<string, ReadonlyMap<string, string>>(),
  };
  const jsStringSpans = new Map<string, LineStringSpans>();
  const addedByPath = new Map<string, DiffLineText[]>();
  for (const file of diff) {
    if (file.hunks === undefined || file.binary === true) continue;
    const added = file.hunks.flatMap((hunk) => hunk.added);
    if (added.length > 0) addedByPath.set(file.path, added);
  }

  const indexSide = (side: "base" | "head", path: string, language: TestLanguage): SideIndex => {
    const lookup = side === "base" ? baseSide : headSide;
    const text = lookup.texts.get(path);
    if (text === undefined) {
      return { ok: false, reason: lookup.dropped.get(path) ?? "missing", hadText: false, fromPythonIndex: false };
    }
    let result: TestIndexResult;
    let imports: string[] | undefined;
    let runner: RunnerNames | undefined;
    let aliases: ReadonlyMap<string, string> | undefined;
    let focus: readonly FocusRecord[] | undefined;
    let selfComparisons: readonly SelfComparisonRecord[] = [];
    let declarationStarts: ReadonlySet<number> | undefined;
    let runnerBindings: { bindings: readonly RunnerBinding[]; exact: boolean } | undefined;
    let fromPython = false;
    if (language === "py") {
      if (pythonSide.unavailable !== null) {
        return { ok: false, reason: pythonSide.unavailable, hadText: true, fromPythonIndex: python !== undefined };
      }
      const found = pythonSide[side].get(path);
      if (found === undefined) return { ok: false, reason: "missing", hadText: true, fromPythonIndex: false };
      result = found.result;
      imports = found.imports ?? [];
      selfComparisons = found.selfComparisons ?? [];
      fromPython = !result.parsed && PYTHON_FILE_REFUSAL_REASONS.includes(result.reason);
    } else {
      const indexed = indexTestFileWithImports(path, text);
      result = indexed.result;
      imports = indexed.imports;
      runner = indexed.runner;
      const moves = indexed.focusMoves ?? [];
      focus = indexed.focus?.map((record, i): FocusRecord => ({ ...record, statement: moves[i]?.statement ?? false }));
      selfComparisons = indexed.selfComparisons ?? [];
      if (indexed.aliases !== undefined && indexed.aliases.length > 0) aliases = new Map(indexed.aliases);
      // CORE-1350: string spans only from a head the parser read with no syntax error, where they are exact, and not
      // from a head with `<!--` or `-->`: a script run by Node (CommonJS, or TypeScript with its types stripped) reads
      // them as comments (Annex B HTML-like comments), where TypeScript reads code or a template.
      const added = side === "head" ? addedByPath.get(path) : undefined;
      if (added !== undefined && result.parsed && result.syntaxErrors === 0 && !holdsHtmlLikeComment(text)) {
        jsStringSpans.set(path, projectRangesToLines(text, indexed.stringRanges ?? [], added));
      }
      if (side === "base") declarationStarts = exactDeclarationStarts(result, text, indexed.declarationStarts);
      if (indexed.runnerBindings !== undefined) {
        runnerBindings = { bindings: indexed.runnerBindings, exact: isExactReading(result, text) };
      }
    }
    const indexed = testsOf(
      result,
      imports,
      runner,
      aliases,
      focus,
      selfComparisons,
      declarationStarts,
      runnerBindings,
    );
    if (indexed.ok) languages.add(language);
    if (indexed.ok && aliases !== undefined) jsAliases[side].set(path, aliases);
    return indexed.ok ? indexed : { ...indexed, fromPythonIndex: fromPython };
  };

  const jsFocus = new Map<string, { base: readonly FocusRecord[]; head: readonly FocusRecord[] }>();
  const selfComparisons = new Map<
    string,
    { base: readonly SelfComparisonRecord[]; head: readonly SelfComparisonRecord[] }
  >();
  const pairs: ComparedTestFile[] = [];
  const unavailable: UncomparedTestFile[] = [];
  const headOnly: AddedTestFile[] = [];
  const compared = [...comparedPaths.values()].sort(
    (a, b) => byCodeUnit(a.basePath, b.basePath) || byCodeUnit(a.headPath, b.headPath),
  );
  for (const file of compared) {
    const base = indexSide("base", file.basePath, file.language);
    const head = indexSide("head", file.headPath, file.language);
    if (base.ok && head.ok) {
      if (base.focus !== undefined && head.focus !== undefined) {
        jsFocus.set(file.headPath, { base: base.focus, head: head.focus });
      }
      selfComparisons.set(file.headPath, { base: base.selfComparisons, head: head.selfComparisons });
      const runnerNames = [
        ...new Set([
          ...(base.runner?.imported ?? []),
          ...(base.runner?.global ?? []),
          ...(head.runner?.imported ?? []),
        ]),
      ].sort(byCodeUnit);
      const baseText = baseSide.texts.get(file.basePath);
      const removed = removedByPair.get(`${file.basePath}\0${file.headPath}`);
      const baseBindingLines =
        base.declarationStarts === undefined || baseText === undefined || removed === undefined
          ? []
          : bindingLinesOf(baseText, removed, base.declarationStarts);
      pairs.push({
        basePath: file.basePath,
        headPath: file.headPath,
        base: base.tests,
        head: head.tests,
        baseMocks: base.mocks,
        headMocks: head.mocks,
        baseGroups: base.groups,
        headGroups: head.groups,
        ...(head.imports === undefined ? {} : { headImports: head.imports }),
        ...(runnerNames.length === 0 ? {} : { runnerNames }),
        ...(baseBindingLines.length === 0 ? {} : { baseBindingLines }),
        ...shadowBindingsOf(base.runnerBindings, head.runnerBindings, runnerNames),
      });
    } else {
      const headReason = head.ok ? null : head.reason;
      const reason = base.ok ? (headReason as string) : base.reason;
      // Only a file whose head side failed can be made unreadable; a head that indexed leaves the flag unset.
      const unreadable = headReason !== null && changeMadeUnreadable(base, headReason);
      const closed = sourcesDropFailsClosed(base, head) || (file.language === "py" && pythonHeadFailsClosed(head));
      unavailable.push({
        path: file.headPath,
        reason,
        ...(unreadable ? { changeMadeUnreadable: true as const } : {}),
        ...(closed ? { failsClosed: true as const } : {}),
      });
      // CORE-356: a head that indexed against a base only the index refused (text held) or the sources dropped as
      // `missing` is judged by TI03's pair pass against a base with no skip. The `unavailable` entry stays as it is.
      if (file.language === "py" && head.ok && !base.ok) {
        const refused = base.hadText && PYTHON_FILE_REFUSAL_REASONS.includes(base.reason);
        if (refused || (!base.hadText && base.reason === "missing")) {
          headOnly.push({
            headPath: file.headPath,
            head: head.tests,
            headMocks: head.mocks,
            headGroups: head.groups,
          });
        }
      }
    }
  }
  unavailable.sort((a, b) => byCodeUnit(a.path, b.path));
  headOnly.sort((a, b) => byCodeUnit(a.headPath, b.headPath));

  const added: AddedTestFile[] = [];
  const unreadAdded: UncomparedTestFile[] = [];
  for (const [headPath, language] of [...addedPaths].sort((a, b) => byCodeUnit(a[0], b[0]))) {
    const head = indexSide("head", headPath, language);
    if (head.ok) {
      if (head.focus !== undefined) jsFocus.set(headPath, { base: [], head: head.focus });
      selfComparisons.set(headPath, { base: [], head: head.selfComparisons });
      added.push({
        headPath,
        head: head.tests,
        headMocks: head.mocks,
        headGroups: head.groups,
        ...(head.imports === undefined ? {} : { headImports: head.imports }),
      });
    } else {
      const closed =
        (!head.hadText && head.reason === BINARY_DIFF_REASON) || (language === "py" && pythonHeadFailsClosed(head));
      unreadAdded.push({ path: headPath, reason: head.reason, ...(closed ? { failsClosed: true as const } : {}) });
    }
  }
  return {
    pairs,
    added,
    unavailable,
    ...(headOnly.length > 0 ? { headOnly } : {}),
    unreadAdded,
    notRun: null,
    languages: [...languages].sort(byCodeUnit),
    ...(jsAliases.base.size > 0 || jsAliases.head.size > 0 ? { jsAliases } : {}),
    ...(jsFocus.size > 0 ? { jsFocus } : {}),
    ...(selfComparisons.size > 0 ? { selfComparisons } : {}),
    ...(jsStringSpans.size > 0 ? { jsStringSpans } : {}),
  };
}
