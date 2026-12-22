import type { DiffFile } from "../diff/unified.js";
import { collapseWhitespace, junitTestId, TEST_ID_MAX_UNITS } from "../junit/testId.js";
import { testLanguage } from "../signals/testLines.js";
import { isTestFile } from "../testFiles.js";
import { indexTestFile } from "../testIndex/indexTestFile.js";
import { MAX_TEST_NAME_CHARS } from "../testIndex/types.js";
import { selectTestSourcePaths, type TestSources } from "../testSources.js";

/** A `todo` test of a changed test file: where it stands, the names of its describes, outermost first, and its title. */
interface TodoTest {
  file: string;
  suites: string[];
  title: string;
  /** The titles of the file's own top-level tests that are no `todo` and that something calls. */
  titles: ReadonlySet<string>;
}

/** The most `todo` tests kept: the author of the change writes them, and every one is looked up. */
const MAX_TODO_TESTS = 20_000;

/**
 * What a reporter puts between the names it joins: a space (jest-junit), a mark between two spaces, or `::`. A mark
 * without the spaces is not one, because it is as likely a part of a name: `a-t` is a test of its own, not `t` in `a`.
 */
const SEPARATORS = [" ", ...[..."›>»·-–—|/:"].map((mark) => ` ${mark} `), "::"];

/** Whether `owner`, the part of an id before the names, is the test file (a path, whole or cut at a directory). */
const namesFile = (owner: string, file: string): boolean =>
  owner === file || owner.endsWith(`/${file}`) || file.endsWith(`/${owner}`);

/** `junitTestId` of a classname and a name that are collapsed already, which only a long id still has to go through. */
function idOf(classname: string, name: string): string {
  const id = `${classname}::${name}`;
  return id.length <= TEST_ID_MAX_UNITS ? id : junitTestId({ classname, file: "", suite: "", name });
}

/** The JS/TS test files the change adds, modifies or renames, to read at HEAD when no test sources are gathered. */
export function selectTodoSourcePaths(diff: readonly DiffFile[]): { base: string[]; head: string[] } {
  const { head } = selectTestSourcePaths(diff);
  return { base: [], head: head.filter((path) => isTestFile(path) && testLanguage(path) === "jsts") };
}

/**
 * The names of a test as an id holds them, or null when an id cannot tell: together they are longer than one, or a name was
 * cut. A describe without a name adds nothing to an id.
 */
function namesOf(path: readonly string[]): string[] | null {
  const names: string[] = [];
  let length = 0;
  for (const part of path) {
    length += part.length;
    if (length > TEST_ID_MAX_UNITS || part.length >= MAX_TEST_NAME_CHARS) return null;
    const name = collapseWhitespace(part);
    if (name !== "") names.push(name);
  }
  return names.length === 0 ? null : names;
}

/**
 * The `todo` tests of the changed JS/TS test files at HEAD; a file is parsed only when its text holds `todo`. One under
 * an `if` is left out when a test of the same names is under an `if` too: the pass may be the other branch's. A `todo`
 * outside an `if` is always one, whatever stands beside it.
 */
function todoTests(sources: TestSources): TodoTest[] {
  const todos: TodoTest[] = [];
  for (const { path, text } of "unavailable" in sources.head ? [] : sources.head.files) {
    if (testLanguage(path) !== "jsts" || !text.includes("todo")) continue;
    const index = indexTestFile(path, text);
    if (!index.parsed) continue;
    const tests = index.tests.filter((block) => block.kind === "test" && !block.nameDynamic);
    const otherBranch = new Set<string>();
    const titles = new Set<string>();
    for (const { path: all, modifiers, guarded } of tests) {
      const names = modifiers.includes("todo") || modifiers.includes("skip") ? null : namesOf(all);
      if (names?.length === 1 && guarded !== "uncalled-function") titles.add(names[0] as string);
      if (names && guarded === "if") otherBranch.add(names.join("\0"));
    }
    for (const { path: all, modifiers, guarded } of tests) {
      const names = modifiers.includes("todo") ? namesOf(all) : null;
      if (names === null || (guarded === "if" && otherBranch.has(names.join("\0")))) continue;
      if (todos.length >= MAX_TODO_TESTS) return todos;
      todos.push({ file: path, suites: names.slice(0, -1), title: names[names.length - 1] as string, titles });
    }
  }
  return todos;
}

/** The ids whose part before a `::` ends like a JS/TS file, by the part after it. */
function idsByNameInFile(ids: readonly string[]): Map<string, Array<{ id: string; owner: string }>> {
  const found = new Map<string, Array<{ id: string; owner: string }>>();
  for (const id of ids) {
    for (let at = id.indexOf("::"); at !== -1; at = id.indexOf("::", at + 1)) {
      if (!/\.[cm]?[jt]sx?$/.test(id.slice(Math.max(0, at - 5), at))) continue;
      const name = id.slice(at + 2);
      const entry = { id, owner: id.slice(0, at) };
      const same = found.get(name);
      if (same === undefined) found.set(name, [entry]);
      else same.push(entry);
    }
  }
  return found;
}

/**
 * Those of the JUnit ids (`junitTestId`) that are a `todo` test in the changed JS/TS test files at HEAD. A `test.todo`
 * never runs, but some JUnit reporters write it like a pass (jest-junit: a `<testcase>` with no child), so only the source
 * tells. Each `todo` is spelled the ways a reporter spells a test: its describes and its title joined by one separator (or
 * the describes by one and the title after a space, as jest-junit's templates do), alone, twice, after its describes or
 * after its file; and an id has to be exactly that. A file that was not read or cannot be indexed gives nothing, and so
 * does a name that is not a plain string.
 */
export function todoTestIds(ids: readonly string[], sources: TestSources | undefined): Set<string> {
  const found = new Set<string>();
  if (sources === undefined || ids.length === 0) return found;
  const wanted = new Set(ids);
  // An id past the limit is cut to one of these two lengths; when none was, a longer spelling cannot match.
  const anyCut = ids.some((id) => id.length === TEST_ID_MAX_UNITS || id.length === TEST_ID_MAX_UNITS - 1);
  const inFile = idsByNameInFile(ids);
  for (const { file, suites, title, titles } of todoTests(sources)) {
    const keep = (id: string) => {
      if (wanted.has(id)) found.add(id);
    };
    const keepPair = (classname: string, name: string) => {
      if (anyCut || classname.length + name.length + 2 <= TEST_ID_MAX_UNITS) keep(idOf(classname, name));
    };
    const spelled = (full: string) => {
      keep(full);
      keepPair(full, full);
      for (const { id, owner } of inFile.get(full) ?? []) if (namesFile(owner, file)) found.add(id);
    };
    if (suites.length === 0) {
      spelled(title);
      // What the template below makes of a test outside a describe.
      if (!titles.has(`-${title}`)) keepPair(`-${title}`, `-${title}`);
      continue;
    }
    for (const separator of SEPARATORS) {
      const owner = suites.join(separator);
      // `{classname}-{title}` for both halves, the template of jest-junit's README; not when a test is really called that.
      const dashed = `${owner}-${title}`;
      if (!titles.has(dashed)) keepPair(dashed, dashed);
      keepPair(owner, title);
      for (const beforeTitle of separator === " " ? [" "] : [separator, " "]) {
        const full = `${owner}${beforeTitle}${title}`;
        spelled(full);
        keepPair(owner, full);
      }
    }
  }
  return found;
}
