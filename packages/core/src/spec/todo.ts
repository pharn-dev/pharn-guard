import { collapseWhitespace } from "../junit/testId.js";
import { testLanguage } from "../signals/testLines.js";
import { indexTestFile } from "../testIndex/indexTestFile.js";
import { MAX_TEST_NAME_CHARS } from "../testIndex/types.js";
import type { TestSources } from "../testSources.js";

/** A `todo` test of a changed test file: where it stands, and its describe names and its own name, outermost first. */
interface TodoTest {
  file: string;
  names: string[];
}

/** The most `todo` tests kept: each id of a contract is compared with each of them, and both are the author's to write. */
const MAX_TODO_TESTS = 20_000;

/** What a reporter puts between the names it joins: `a > b`, `a › b`, `a - b`, `a::b`, `a b`. */
const SEPARATORS = " >›»·-–—/|:.,";

/**
 * What is left of `text` once the names stand at its end, in order and with only separators between them (at least one),
 * or null when they do not.
 */
function beforeNames(text: string, names: readonly string[]): string | null {
  let rest = text;
  for (let i = names.length - 1; i >= 0; i--) {
    const name = names[i] as string;
    if (!rest.endsWith(name)) return null;
    rest = rest.slice(0, rest.length - name.length);
    if (i === 0) break;
    let end = rest.length;
    while (end > 0 && SEPARATORS.includes(rest[end - 1] as string)) end--;
    if (end === rest.length) return null;
    rest = rest.slice(0, end);
  }
  return rest;
}

/** Whether `owner`, the part of an id before the names, is the test file (a path, whole or cut at a directory). */
const namesFile = (owner: string, file: string): boolean =>
  owner === file || owner.endsWith(`/${file}`) || (owner.includes(".") && file.endsWith(`/${owner}`));

/** Whether a JUnit id (`junitTestId`) is this test: its names, after nothing, its file, or the same names again. */
function isTodo(id: string, { file, names }: TodoTest): boolean {
  const before = beforeNames(id, names);
  if (before === null) return false;
  if (before === "") return true;
  if (!before.endsWith("::")) return false;
  const owner = before.slice(0, -2);
  return namesFile(owner, file) || beforeNames(owner, names) === "";
}

/**
 * A test for the ids of `todo` tests in the changed JS/TS test files at HEAD. A `test.todo` never runs, but some JUnit
 * reporters write it like a pass (jest-junit: a `<testcase>` with no child), so only the source tells. Compared strictly:
 * another test whose id only ends in the same words does not match. A file is parsed only when its text holds `todo`; a
 * file that was not read or cannot be indexed gives nothing, and so does a name that is not a plain string.
 */
export function todoTestMatcher(sources: TestSources | undefined): (id: string) => boolean {
  if (sources === undefined || "unavailable" in sources.head) return () => false;
  const todos: TodoTest[] = [];
  for (const { path, text } of sources.head.files) {
    if (testLanguage(path) !== "jsts" || !text.includes("todo")) continue;
    const index = indexTestFile(path, text);
    if (!index.parsed) continue;
    for (const block of index.tests) {
      if (block.kind !== "test" || block.nameDynamic || !block.modifiers.includes("todo")) continue;
      const names = block.path.map(collapseWhitespace);
      if (names.some((name) => name === "" || name.length >= MAX_TEST_NAME_CHARS)) continue;
      if (todos.length >= MAX_TODO_TESTS) break;
      todos.push({ file: path, names });
    }
  }
  return (id) => todos.some((todo) => isTodo(id, todo));
}
