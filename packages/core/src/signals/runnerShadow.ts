import type { DiffFile } from "../diff/unified.js";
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
 * whose one argument is a runner module, optionally followed by `.member` accesses, a `;` and a `//` comment, with white
 * space allowed between the parts. The module is a `'` or `"` string with no backslash. Anything else after the call
 * (`|| stub`, a second statement, an unclosed call) is not a runner require, so the binding is still read as a shadow.
 */
function isRunnerRequire(text: string, from: number): boolean {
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
  while (text[at] === ".") {
    const start = skipBlanks(text, at + 1);
    const end = identifierEnd(text, start);
    if (end === start) return false;
    at = skipBlanks(text, end);
  }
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
    if (!names.has(name) || isRunnerRequire(text, end)) return null;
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
