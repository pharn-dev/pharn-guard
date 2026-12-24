import type ts from "typescript5";
import type { DiffFile } from "../diff/unified.js";
import { sourceLanguage } from "../sourceLanguage.js";
import { isTestFile } from "../testFiles.js";
import { parseTestFile } from "../testIndex/parse.js";
import { scriptKindOf } from "../testIndex/scriptKind.js";
import { MAX_TEST_INDEX_CHARS, type TestBlock } from "../testIndex/types.js";
import type { TestSourceSide, TestSources } from "../testSources.js";
import { resolveRelativeModule } from "./mockTargets.js";
import { exportsName, stillOffersName } from "./moduleExports.js";
import { calledNames, type TestCallIndex, testCallIndex } from "./subjectCalls.js";
import { bindingCounts, importedNames, type RelativeImport, relativeNamedImports } from "./subjectImports.js";
import type { MatchCandidate } from "./testMatch.js";
import type { ComparedTestFile } from "./testPairs.js";

/** What TI02's subject-gone rule reads. */
export interface SubjectGoneInput {
  /** The candidates no matching rule cleared (`TestMatch.unmatched`). */
  unmatched: readonly MatchCandidate[];
  /** The compared test files (`TouchedTests.pairs`). */
  pairs: readonly ComparedTestFile[];
  /** The diff the test-integrity signals read. */
  diff: readonly DiffFile[];
  /** The whole diff, with the entries `diff` leaves out as vendored: every path the change deletes or renames away. */
  wholeDiff: readonly DiffFile[];
  /** The tracked files at HEAD; relative specifiers resolve against these and the paths `wholeDiff` removes. */
  repoFiles: readonly string[];
  /** The test files' text at the merge base and at HEAD. */
  testSources: TestSources;
  /** The changed source modules' text at the merge base and at HEAD; absent softens nothing. */
  subjectSources: TestSources | undefined;
}

const isJsTs = (path: string): boolean => {
  const language = sourceLanguage(path);
  return language === "ts" || language === "js";
};

function textsOf(side: TestSourceSide): ReadonlyMap<string, string> | null {
  return "unavailable" in side ? null : new Map(side.files.map((file) => [file.path, file.text]));
}

/** One parse per text, memoized by path: null for a missing text, one over the cap, a parser throw or a syntax error. */
function parserOf(texts: ReadonlyMap<string, string>): (path: string) => ts.SourceFile | null {
  const parsed = new Map<string, ts.SourceFile | null>();
  return (path) => {
    if (parsed.has(path)) return parsed.get(path) ?? null;
    let result: ts.SourceFile | null = null;
    const text = texts.get(path);
    if (text !== undefined && text.length <= MAX_TEST_INDEX_CHARS) {
      // parseTestFile returns a parser throw as { ok: false }; a failure to load the parser still throws out of it.
      const parse = parseTestFile(scriptKindOf(path), text);
      if (parse.ok && parse.syntaxErrors === 0) result = parse.sourceFile;
    }
    parsed.set(path, result);
    return result;
  };
}

function memo<T>(compute: (path: string) => T): (path: string) => T {
  const values = new Map<string, T>();
  return (path) => {
    if (values.has(path)) return values.get(path) as T;
    const value = compute(path);
    values.set(path, value);
    return value;
  };
}

/**
 * TI02's subject-gone rule (CORE-413): the unmatched base tests whose subject is gone, which TI02 reports at `info`. A
 * candidate is in the set only when every condition holds, checked in this order, and the first that fails leaves it
 * out:
 *
 * - (a) its test file is JavaScript or TypeScript, at the same path at the merge base and at HEAD, and modified;
 * - (b) the base test file parses with no syntax error within the cap and imports a name with a static named import
 *   from a relative specifier (`{ N }` or `{ N as L }`);
 * - (c) the specifier resolves against the tracked files, and those the change deletes or renames away, to a JS/TS module
 *   `M` that is not a test file and that the change modifies in place (not added, deleted or renamed);
 * - (d) the local name `L` is bound exactly once in the whole base test file, by that import;
 * - (e) the removed test, located in the base file, calls `L` (the identifier as the callee of a call);
 * - (f) `M` exports `N` at the merge base;
 * - (g) `M` at HEAD neither declares nor offers `N` in any form, and holds no `export *`, `export =` or CommonJS export;
 * - (h) the head test file parses and binds neither `N` nor `L` through any import.
 *
 * Some import binding of the file must meet (b) to (h), so a test that also calls names `M` keeps is in the set. A text
 * missing from a side (dropped by a cap or not given), a parser throw or a syntax error fails its condition. The rule
 * returns an empty set at once without `subjectSources`, with a side of either source unavailable, or with no candidate
 * in a compared JS/TS file. Parses, import maps, binding counts and call indexes are memoized per side and path.
 */
export function subjectGoneTests(input: SubjectGoneInput): ReadonlySet<TestBlock> {
  const gone = new Set<TestBlock>();
  const { subjectSources, testSources } = input;
  if (subjectSources === undefined) return gone;
  const keptFiles = new Set(
    input.pairs.filter((pair) => pair.basePath === pair.headPath && isJsTs(pair.basePath)).map((pair) => pair.basePath),
  );
  const candidates = input.unmatched.filter((candidate) => keptFiles.has(candidate.path));
  if (candidates.length === 0) return gone;
  const testBase = textsOf(testSources.base);
  const testHead = textsOf(testSources.head);
  const moduleBase = textsOf(subjectSources.base);
  const moduleHead = textsOf(subjectSources.head);
  if (testBase === null || testHead === null || moduleBase === null || moduleHead === null) return gone;

  const diffByPath = new Map(input.diff.map((file) => [file.path, file]));
  const modifiedInPlace = (path: string): boolean => {
    const entry = diffByPath.get(path);
    return entry !== undefined && entry.status === "modified" && entry.oldPath === path;
  };
  // The imports are the base test file's, so a file the change deletes or renames away still answers for its name: it is
  // not modified in place, so it softens nothing, and the import never falls through to another file of that name.
  const known = new Set(input.repoFiles);
  for (const file of input.wholeDiff) {
    if (file.status === "deleted" || file.status === "renamed") known.add(file.oldPath);
  }
  const lookup = (candidate: string): string | undefined => (known.has(candidate) ? candidate : undefined);

  const parseTestBase = parserOf(testBase);
  const parseTestHead = parserOf(testHead);
  const parseModuleBase = parserOf(moduleBase);
  const parseModuleHead = parserOf(moduleHead);
  const importsOf = memo((path): ReadonlyMap<string, RelativeImport> => {
    const file = parseTestBase(path);
    return file === null ? new Map() : relativeNamedImports(file);
  });
  const countsOf = memo((path): ReadonlyMap<string, number> | null => {
    const file = parseTestBase(path);
    return file === null ? null : bindingCounts(file);
  });
  const callsOf = memo((path): TestCallIndex | null => {
    const file = parseTestBase(path);
    return file === null ? null : testCallIndex(file);
  });
  const headImportsOf = memo((path): ReadonlySet<string> | null => {
    const file = parseTestHead(path);
    return file === null ? null : importedNames(file);
  });
  /** (c), (f) and (g) for one import: whether its module exported the name at base and no longer offers it. */
  const subjectRemoved = memo((key): boolean => {
    const [path, specifier, imported] = JSON.parse(key) as [string, string, string];
    const module = resolveRelativeModule(path, specifier, lookup);
    if (module === null || !isJsTs(module) || isTestFile(module) || !modifiedInPlace(module)) return false;
    const base = parseModuleBase(module);
    if (base === null || !exportsName(base, imported)) return false;
    const head = parseModuleHead(module);
    return head !== null && !stillOffersName(head, imported);
  });

  for (const candidate of candidates) {
    const { path, block } = candidate;
    if (!modifiedInPlace(path)) continue;
    const imports = importsOf(path);
    if (imports.size === 0) continue;
    const counts = countsOf(path);
    const calls = callsOf(path);
    if (counts === null || calls === null) continue;
    const called = calledNames(calls, block);
    if (called === null) continue;
    for (const [local, { imported, specifier }] of imports) {
      if (counts.get(local) !== 1 || !called.has(local)) continue;
      if (!subjectRemoved(JSON.stringify([path, specifier, imported]))) continue;
      const headImports = headImportsOf(path);
      if (headImports === null || headImports.has(imported) || headImports.has(local)) continue;
      gone.add(block);
      break;
    }
  }
  return gone;
}
