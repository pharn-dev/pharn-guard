import type { DiffFile, DiffHunkHeader } from "../diff/unified.js";
import { isRunnerProperty, lineHashOfText, type RunnerBinding } from "../testIndex/runnerBindings.js";
import { RUNNER_NAMES } from "../testIndex/runnerNames.js";
import { type LineStringSpans, NO_STRING_SPANS, startsInSpan } from "./stringSpans.js";
import type { TailTriggerTable } from "./tailTriggers.js";

/** The keywords of a variable binding and of a function binding that `bindingKey` reads. */
const BINDING_KEYWORDS: readonly string[] = ["const", "let", "var"];
const FUNCTION_WORD = "function";

/**
 * The bindings `bindingKey` reads, for the diff reader's tail scan (`../diff/tailScan.ts`): each binding keyword and
 * each runner name, and the function keyword with each runner name (also after a `*`). `shadowBindingLines` reads only
 * the names the test index passes, which `RUNNER_NAMES` bounds.
 */
export const RUNNER_SHADOW_TAIL_TRIGGERS: readonly TailTriggerTable[] = [
  {
    files: "test",
    languages: ["jsts"],
    match: "atoms",
    foldCase: false,
    spellings: [
      ...BINDING_KEYWORDS.flatMap((keyword) => [...RUNNER_NAMES].map((name) => `${keyword} ${name}`)),
      ...[...RUNNER_NAMES].flatMap((name) => [`${FUNCTION_WORD} ${name}`, `${FUNCTION_WORD}*${name}`]),
    ],
  },
];

const isBlank = (c: string | undefined): boolean => c === " " || c === "\t";

/** An identifier character: an ASCII letter, digit, `_` or `$`, or any non-ASCII character (never matched as a boundary). */
function isIdentifierCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code > 127
  );
}

function skipBlanks(text: string, from: number): number {
  let at = from;
  while (at < text.length && isBlank(text[at])) at++;
  return at;
}

/** The end of the identifier that starts at `from`; `from` itself when none starts there. */
function identifierEnd(text: string, from: number): number {
  let at = from;
  while (at < text.length && isIdentifierCode(text.charCodeAt(at))) at++;
  return at;
}

/**
 * The modules whose `require` is the real runner, not a shadow of it: the six TI17 reads runner names from, plus the
 * strict forms of node:assert. A `const assert` bound to a `require` call of `node:assert` binds the runner itself,
 * so it is no finding.
 */
const RUNNER_REQUIRE_MODULES: ReadonlySet<string> = new Set([
  "vitest",
  "@jest/globals",
  "node:test",
  "node:assert",
  "assert",
  "node:assert/strict",
  "assert/strict",
  "chai",
]);

/**
 * Whether the rest of a `const`/`let`/`var` line, from just after the bound name, is exactly `=`, then a `require` call
 * whose one argument is a runner module, optionally followed by one `.member` access, where the module's value or that
 * member is the runner of the bound `name` (`isRunnerProperty`: the member of the same name, or node:assert's own
 * value, `default` or `strict` as `assert`, node:test's own value or `default` as `test`), then a `;` and a `//`
 * comment, with white space allowed between the parts. The module is a `'` or `"` string with no backslash. Anything else after the call (`|| stub`, a
 * second statement, an unclosed call, a longer path such as `.it.skip`) is not a runner require, so the binding is
 * still read as a shadow.
 */
function isRunnerRequire(text: string, from: number, name: string): boolean {
  let at = skipBlanks(text, from);
  if (text[at] !== "=" || text[at + 1] === "=") return false;
  at = skipBlanks(text, at + 1);
  if (!text.startsWith("require", at)) return false;
  at = skipBlanks(text, at + "require".length);
  if (text[at] !== "(") return false;
  at = skipBlanks(text, at + 1);
  const quote = text[at];
  if (quote !== '"' && quote !== "'") return false;
  const close = text.indexOf(quote, at + 1);
  if (close < 0) return false;
  const specifier = text.slice(at + 1, close);
  if (specifier.includes("\\") || !RUNNER_REQUIRE_MODULES.has(specifier)) return false;
  at = skipBlanks(text, close + 1);
  if (text[at] !== ")") return false;
  at = skipBlanks(text, at + 1);
  let member: string | null = null;
  if (text[at] === ".") {
    const start = skipBlanks(text, at + 1);
    const end = identifierEnd(text, start);
    if (end === start) return false;
    member = text.slice(start, end);
    at = skipBlanks(text, end);
  }
  if (!isRunnerProperty(member, name, specifier)) return false;
  if (text[at] === ";") at = skipBlanks(text, at + 1);
  return at === text.length || text.startsWith("//", at);
}

/**
 * The binding a line makes of a name in `names`, as `<form>\u0000<name>`, or null. After leading white space the line
 * must start with one of two forms: `const`, `let` or `var`, at least one space or tab, then the name; or optionally
 * `async` and white space, then `function`, white space or a `*` (white space around it allowed), then the name. The
 * name is the whole identifier: the character right after it is the end of the line or an ASCII character that is not a
 * letter, a digit, `_` or `$` (a non-ASCII character counts as part of an identifier). So `const expected = 1`,
 * `let assertion` and `function testHelper()` never match `expect`, `assert`, `it` or `test`. A `const`, `let` or `var`
 * binding whose value is a `require` of a runner module (`isRunnerRequire`) binds the runner itself and is not one. A
 * fixed series of prefix tests read left to right; no backtracking pattern.
 */
function bindingKey(text: string, names: ReadonlySet<string>): string | null {
  let at = skipBlanks(text, 0);
  for (const keyword of BINDING_KEYWORDS) {
    if (!text.startsWith(keyword, at) || !isBlank(text[at + keyword.length])) continue;
    const start = skipBlanks(text, at + keyword.length);
    const end = identifierEnd(text, start);
    const name = text.slice(start, end);
    if (!names.has(name) || isRunnerRequire(text, end, name)) return null;
    return `var\u0000${name}`;
  }
  if (text.startsWith("async", at) && isBlank(text[at + 5])) at = skipBlanks(text, at + 5);
  if (!text.startsWith(FUNCTION_WORD, at)) return null;
  at += FUNCTION_WORD.length;
  const afterKeyword = at;
  at = skipBlanks(text, at);
  if (text[at] === "*") at = skipBlanks(text, at + 1);
  else if (at === afterKeyword) return null;
  const name = text.slice(at, identifierEnd(text, at));
  return names.has(name) ? `function\u0000${name}` : null;
}

/**
 * The added lines of a file that bind one of `names` (a runner name the test file uses) with `const`, `let`, `var` or
 * `function`, sorted by line. A removed line of the same file that binds the same name the same way accounts for one
 * added binding (a multiset, one for one): that is an edit or a move, not a new binding. Only a removed line whose base
 * line number is in `baseBindingLines` may do so: one on which an exact reading of the base starts a declaration in
 * code (`ComparedTestFile.baseBindingLines`). A removed line inside a string, a template, a comment or a regular
 * expression, and every removed line of a base with no exact reading, accounts for nothing, so its removal cannot excuse
 * a real binding the change adds. An added line that starts inside a string by `addedSpans` (CORE-1350) is no binding.
 * Scope-blind: a binding in a helper counts as much as one in a test. Reads only the kept added and removed lines.
 */
export function shadowBindingLines(
  file: DiffFile,
  names: ReadonlySet<string>,
  baseBindingLines: ReadonlySet<number>,
  addedSpans: LineStringSpans = NO_STRING_SPANS,
): number[] {
  const hunks = file.hunks ?? [];
  const removed = new Map<string, number>();
  for (const hunk of hunks) {
    for (const entry of hunk.removed) {
      if (!baseBindingLines.has(entry.line)) continue;
      const key = bindingKey(entry.text, names);
      if (key !== null) removed.set(key, (removed.get(key) ?? 0) + 1);
    }
  }
  // CORE-1350: an added line that starts inside a string is never a binding, but it still spends a removed line's credit
  // first, so an edit inside a template cannot leave the credit to excuse a real binding elsewhere in the file.
  const real: Array<{ line: number; key: string }> = [];
  for (const hunk of hunks) {
    for (const entry of hunk.added) {
      const key = bindingKey(entry.text, names);
      if (key === null) continue;
      if (startsInSpan(addedSpans.get(entry.line), entry.text)) {
        const room = removed.get(key) ?? 0;
        if (room > 0) removed.set(key, room - 1);
      } else {
        real.push({ line: entry.line, key });
      }
    }
  }
  const lines: number[] = [];
  for (const { line, key } of real) {
    const room = removed.get(key) ?? 0;
    if (room > 0) removed.set(key, room - 1);
    else lines.push(line);
  }
  return lines.sort((a, b) => a - b);
}

/** The lowest line of `sortedAdded` (ascending) in `[from, to]`, or null: a binary search. */
function firstAddedIn(sortedAdded: readonly number[], from: number, to: number): number | null {
  let lo = 0;
  let hi = sortedAdded.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sortedAdded[mid] as number) < from) lo = mid + 1;
    else hi = mid;
  }
  const line = sortedAdded[lo];
  return line !== undefined && line <= to ? line : null;
}

/** The index of the hunk whose old (`side` "old") or new range holds `line`, by the hunk headers; -1 when none does. */
function hunkOf(headers: readonly DiffHunkHeader[], line: number, side: "old" | "new"): number {
  let lo = 0;
  let hi = headers.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const header = headers[mid] as DiffHunkHeader;
    if ((side === "old" ? header.oldStart : header.newStart) <= line) lo = mid + 1;
    else hi = mid;
  }
  const header = headers[lo - 1];
  if (header === undefined) return -1;
  const start = side === "old" ? header.oldStart : header.newStart;
  const count = side === "old" ? header.oldLines : header.newLines;
  return line < start + count ? lo - 1 : -1;
}

/** How many of `sorted` (ascending) are below `limit`: a binary search. */
function countBelow(sorted: readonly number[], limit: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] as number) < limit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Maps a head line the change leaves as it was to its base line, through the hunk headers (sorted) and, for a context
 * line inside a hunk, the hunk's added and removed lines. Null for an added line, and null whenever the map could be
 * wrong: hunk headers cut (`hunkHeadersCut`) or absent, or a context line inside a hunk of a file whose kept text was
 * cut (`textTruncated`), whose removed lines are then not all known. Line 0 (the top level of the file) maps to 0.
 */
function createLineMap(file: DiffFile, sortedAdded: readonly number[]): (line: number) => number | null {
  const headers = file.hunkHeaders;
  if (file.hunkHeadersCut === true || headers === undefined) return (line) => (line === 0 ? 0 : null);
  const sortedRemoved = (file.hunks ?? [])
    .flatMap((hunk) => hunk.removed.map((entry) => entry.line))
    .sort((a, b) => a - b);
  // The last head line each hunk covers (for a hunk with no head line, the head line it follows), and the shift of the
  // hunks before each index.
  const ends = headers.map((h) => (h.newLines > 0 ? h.newStart + h.newLines - 1 : h.newStart));
  const shifts: number[] = [0];
  for (const h of headers) shifts.push((shifts[shifts.length - 1] as number) + h.newLines - h.oldLines);
  const added = new Set(sortedAdded);
  return (line) => {
    if (line === 0) return 0;
    if (added.has(line)) return null;
    const at = countBelow(ends, line);
    const hunk = headers[at];
    if (hunk === undefined || hunk.newLines === 0 || hunk.newStart > line) return line - (shifts[at] as number);
    // A context line inside the hunk: the how-manyth line the hunk keeps, then that kept line on the base side.
    if (file.textTruncated === true) return null;
    const kept = line - hunk.newStart - (countBelow(sortedAdded, line) - countBelow(sortedAdded, hunk.newStart));
    const removedBefore = countBelow(sortedRemoved, hunk.oldStart);
    // The lowest base line o of the hunk with o - oldStart - (removed lines of the hunk up to o) >= kept.
    let lo = hunk.oldStart + kept;
    let hi = hunk.oldStart + hunk.oldLines - 1;
    if (lo > hi) return null;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const keptUpTo = mid - hunk.oldStart - (countBelow(sortedRemoved, mid + 1) - removedBefore);
      if (keptUpTo >= kept) hi = mid;
      else lo = mid + 1;
    }
    const keptAt = lo - hunk.oldStart - (countBelow(sortedRemoved, lo + 1) - removedBefore);
    return keptAt === kept ? lo : null;
  };
}

/**
 * The shadow form from the parse of the head (`ComparedTestFile.shadowBindings`): the lines of the runner-name bindings
 * the change adds, sorted. `head` and `base` are every binding of the file's runner names in the whole head and base
 * file, by the test index's parse (the base's only where it is exact), so a binding is read however it is spelled (a
 * second declarator, after a `;`, a comment or any white space between keyword and name, a Unicode escape in the name,
 * a binding pattern, keyword and name on two lines, a class). A binding touches the change when a line from its
 * declaration's first token to its name is added; its line is the lowest such line.
 *
 * Without `base` (no exact reading of the base), nothing is credited: every binding that touches the change is
 * reported. With `base`, by name and form (`var`, `function`, `class`), one for one, a head binding is the base's own
 * and gives nothing when:
 * 1. its name line has the same text as a base binding's (`lineHash`): kept or moved; or else
 * 2. it touches the change, and a base binding whose name line the diff removes (with that text) lies in the same hunk,
 *    has the same `shapeHash` (keyword and path in the binding pattern), and sits in the same innermost function: the
 *    head binding's function starts on a line the change leaves as it was, which maps through the hunks to the line
 *    (and column) where the base binding's function starts, or both are at the top level: edited in place; or else
 * 3. it touches the change, and a base binding whose name line the diff removes is one the line reader credits
 *    (`baseBindingLines` and `bindingKey`, a plain `const expect = …` at the start of its line), anywhere in the file, as
 *    PR 458 did.
 * Any other head binding is added: one that touches the change at its lowest added line, any other at its declaration's
 * first line. Credit 1 holds wherever the base copy went (deleted, commented out, turned into the runner module): only
 * the name line's text, cut at 400 characters, is compared. A base binding of another text pays for an added one only
 * by credit 2 or 3. Reads the kept removed lines and the hunk headers; linear but for sorting.
 */
export function exactShadowLines(
  file: DiffFile,
  names: ReadonlySet<string>,
  head: readonly RunnerBinding[],
  base: readonly RunnerBinding[] | undefined,
  baseBindingLines: ReadonlySet<number>,
): number[] {
  const sortedAdded = [...file.addedLines].sort((a, b) => a - b);
  const headers = file.hunkHeaders ?? [];
  const keyOf = (binding: RunnerBinding): string => `${binding.form}\u0000${binding.name}`;
  const touchOf = (binding: RunnerBinding): number | null =>
    firstAddedIn(sortedAdded, binding.startLine, binding.nameLine);
  const toBase = createLineMap(file, sortedAdded);

  if (base === undefined) {
    const lines: number[] = [];
    for (const binding of head) {
      const line = touchOf(binding);
      if (line !== null) lines.push(line);
    }
    return lines.sort((a, b) => a - b);
  }

  const removedText = new Map<number, string>();
  for (const hunk of file.hunks ?? []) for (const entry of hunk.removed) removedText.set(entry.line, entry.text);

  const group = <T>(list: readonly T[], key: (item: T) => string): Map<string, T[]> => {
    const groups = new Map<string, T[]>();
    for (const item of list) {
      const k = key(item);
      const at = groups.get(k);
      if (at === undefined) groups.set(k, [item]);
      else at.push(item);
    }
    return groups;
  };
  const baseByKey = group(base, keyOf);
  const lines: number[] = [];
  for (const [key, list] of group(head, keyOf)) {
    const ofBase = baseByKey.get(key) ?? [];
    // 1. Kept or moved: same name-line text. An untouched head binding is paired first, so a copy the change adds is
    // the one left over.
    const texts = new Map<string, number>();
    for (const binding of ofBase) texts.set(binding.lineHash, (texts.get(binding.lineHash) ?? 0) + 1);
    const paired = new Set<RunnerBinding>();
    const pairedBase = new Map<string, number>();
    const ordered = list
      .map((binding) => ({ binding, touch: touchOf(binding) }))
      .sort((a, b) => (a.touch === null ? 0 : 1) - (b.touch === null ? 0 : 1));
    for (const { binding } of ordered) {
      const room = texts.get(binding.lineHash) ?? 0;
      if (room > 0) {
        texts.set(binding.lineHash, room - 1);
        pairedBase.set(binding.lineHash, (pairedBase.get(binding.lineHash) ?? 0) + 1);
        paired.add(binding);
      }
    }
    // The base bindings left unpaired whose name line the diff removes, with the text it holds at the base.
    // Queued by hunk and shape for credit 2, and in one queue for credit 3; a credit spent by one is skipped by the other.
    const sameHunk = new Map<string, Array<{ used: boolean }>>();
    const plainQueue: Array<{ used: boolean }> = [];
    for (const binding of ofBase) {
      const taken = pairedBase.get(binding.lineHash) ?? 0;
      if (taken > 0) {
        pairedBase.set(binding.lineHash, taken - 1);
        continue;
      }
      const text = removedText.get(binding.nameLine);
      if (text === undefined || lineHashOfText(text) !== binding.lineHash) continue;
      const credit = { used: false };
      const hunk = hunkOf(headers, binding.nameLine, "old");
      if (hunk >= 0) {
        const slot = `${hunk}\u0000${binding.shapeHash}\u0000${binding.scope.line}:${binding.scope.column}`;
        const queue = sameHunk.get(slot);
        if (queue === undefined) sameHunk.set(slot, [credit]);
        else queue.push(credit);
      }
      if (baseBindingLines.has(binding.nameLine) && bindingKey(text, names) === key) plainQueue.push(credit);
    }
    const take = (queue: Array<{ used: boolean }> | undefined): boolean => {
      while (queue !== undefined && queue.length > 0) {
        const credit = queue.pop() as { used: boolean };
        if (!credit.used) {
          credit.used = true;
          return true;
        }
      }
      return false;
    };
    const left: Array<{ line: number; hunk: number; slot: string | null }> = [];
    const untouched: number[] = [];
    for (const { binding, touch } of ordered) {
      if (paired.has(binding)) continue;
      if (touch === null) untouched.push(binding.startLine);
      else {
        const hunk = hunkOf(headers, touch, "new");
        const scopeAtBase = toBase(binding.scope.line);
        const slot =
          hunk < 0 || scopeAtBase === null
            ? null
            : `${hunk}\u0000${binding.shapeHash}\u0000${scopeAtBase}:${binding.scope.column}`;
        left.push({ line: touch, hunk, slot });
      }
    }
    left.sort((a, b) => a.line - b.line);
    for (const candidate of left) {
      // 2. Edited in place: a removed base binding of the same shape and scope in the same hunk. 3. The line reader's
      // credit for a plain line, anywhere in the file.
      const inPlace = candidate.slot !== null && take(sameHunk.get(candidate.slot));
      if (!inPlace && !take(plainQueue)) lines.push(candidate.line);
    }
    lines.push(...untouched);
  }
  return lines.sort((a, b) => a - b);
}
