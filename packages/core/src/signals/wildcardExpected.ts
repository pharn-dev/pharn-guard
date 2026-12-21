import type { DiffFile, DiffHunk, DiffLineText } from "../diff/unified.js";
import { ASSERT_WORD, isBlank, skipBlanks } from "./alwaysTrue.js";
import { ASSERT_EQUAL_OPEN } from "./selfComparison.js";
import { type LineStringSpans, NO_STRING_SPANS, type StringSpan, stringSpanEndAt } from "./stringSpans.js";
import type { TailTriggerTable } from "./tailTriggers.js";

/**
 * The wildcard-in-place-of-an-expected-value scanner behind TI17. A line is an equality line of its language, and its
 * expected side is a wildcard when it is exactly the wildcard form:
 *
 * - JavaScript and TypeScript: any `.toBe(`, `.toEqual(` or `.toStrictEqual(` on the line is followed by blanks,
 *   `expect.anything()`, blanks and `)`. That is an O(1) check after each opener, so a wildcard nested in an object
 *   (`{ id: expect.anything() }`) and a call matcher (`toHaveBeenCalledWith`) never qualify.
 * - Python: `assert <a> == <b>` (the first top-level `==`) opening the line, or any `assertEqual(<a>, <b>)` on it, has
 *   `<b>` equal to `ANY`, `mock.ANY` or `unittest.mock.ANY`, by name (no import is checked).
 *
 * An opener inside a string or template literal is not read on an added line where an exact reading of the head file
 * gives the line's string spans (`stringSpans.ts`); a removed line, and a line read from the diff alone, are read whole.
 *
 * Per hunk, an added wildcard line first cancels a removed wildcard line with the same normalized text (a move or a
 * re-indent), then each remaining added wildcard line consumes one removed equality line of the hunk with an opener
 * whose expected side is not a wildcard: a consumed added line is a finding. A wildcard that replaces nothing, or whose replaced line
 * is in another hunk, is not reported. Every pass reads each line left to right once, so the time is linear.
 */

/** The most characters of a kept line that are read (the diff reader already cuts lines at 400). */
const MAX_LINE = 400;

const JS_OPENERS = [".toBe(", ".toEqual(", ".toStrictEqual("] as const;
const JS_WILDCARD = ["expect", "anything()"].join(".");
const PY_WILDCARDS: ReadonlySet<string> = new Set(["ANY", "mock.ANY", "unittest.mock.ANY"]);

/**
 * The spellings the equality readers find, for the diff reader's tail scan (`../diff/tailScan.ts`): the JavaScript
 * openers and wildcard as substrings (`indexOf`, `startsWith`), the Python `assertEqual(` opener as a substring, and the
 * Python `assert` word and wildcard names as atoms.
 */
export const WILDCARD_TAIL_TRIGGERS: readonly TailTriggerTable[] = [
  {
    files: "test",
    languages: ["jsts"],
    match: "substring",
    foldCase: false,
    spellings: [...JS_OPENERS, JS_WILDCARD],
  },
  { files: "test", languages: ["python"], match: "substring", foldCase: false, spellings: [ASSERT_EQUAL_OPEN] },
  {
    files: "test",
    languages: ["python"],
    match: "atoms",
    foldCase: false,
    spellings: [ASSERT_WORD, ...PY_WILDCARDS],
  },
];

/**
 * An equality line: whether one of its openers has the wildcard as its expected side (`wildcard`), and whether one has
 * another expected side (`plain`). A line can be both.
 */
interface Equality {
  wildcard: boolean;
  plain: boolean;
}

/**
 * An equality line of a JavaScript or TypeScript test: a line with an opener outside string and template literals, and
 * whether any such opener's argument is the wildcard (CORE-1350: every opener on the line, not only the first, so a
 * wildcard after another assertion or after a string holding one is read).
 */
function jsEquality(text: string, spans: readonly StringSpan[] | undefined): Equality | null {
  let wildcard = false;
  let plain = false;
  for (const opener of JS_OPENERS) {
    let at = text.indexOf(opener);
    while (at !== -1) {
      const spanEnd = stringSpanEndAt(spans, at);
      if (spanEnd !== -1) {
        at = text.indexOf(opener, spanEnd);
        continue;
      }
      let i = skipBlanks(text, at + opener.length);
      let isWildcard = false;
      if (text.startsWith(JS_WILDCARD, i)) {
        i = skipBlanks(text, i + JS_WILDCARD.length);
        isWildcard = text.charAt(i) === ")";
      }
      if (isWildcard) wildcard = true;
      else plain = true;
      at = text.indexOf(opener, at + opener.length);
    }
  }
  return wildcard || plain ? { wildcard, plain } : null;
}

/**
 * The text of the second operand: from `from`, read to the first top-level stop (`,` or `#`; also `)` when
 * `closeStops`), with quotes and brackets tracked. Trimmed.
 */
function operandFrom(text: string, from: number, closeStops: boolean): string {
  let depth = 0;
  let quote = "";
  let end = text.length;
  for (let i = from; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0 && closeStops) {
        end = i;
        break;
      }
      depth--;
    } else if (depth === 0 && (c === "," || c === "#")) {
      end = i;
      break;
    }
  }
  return text.slice(from, end).trim();
}

/** The index of the first top-level `==` at or after `from` (quotes and brackets tracked), or -1. */
function topLevelEquals(text: string, from: number): number {
  let depth = 0;
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "#" && depth <= 0) return -1;
    else if (c === "=" && depth === 0 && text.charAt(i + 1) === "=") {
      const before = i === 0 ? "" : text.charAt(i - 1);
      if (before !== "!" && before !== "<" && before !== ">" && before !== "=") return i;
      i++;
    }
  }
  return -1;
}

/** The index just after the top-level comma that ends the first argument of the call whose `(` is at `open`, or -1. */
function secondArgument(text: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open + 1; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return -1;
      depth--;
    } else if (c === "," && depth === 0) return i + 1;
  }
  return -1;
}

/**
 * An equality line of a Python test: an `assert a == b` line opening the line, or a line with an `assertEqual(a, b)`
 * outside string literals, and whether `b` is the wildcard (for `assertEqual`, in any of them: CORE-1350).
 */
function pyEquality(text: string, spans: readonly StringSpan[] | undefined): Equality | null {
  const start = skipBlanks(text, 0);
  const wordAt = start + ASSERT_WORD.length;
  if (stringSpanEndAt(spans, start) === -1 && text.startsWith(ASSERT_WORD, start) && isBlank(text.charAt(wordAt))) {
    const equals = topLevelEquals(text, wordAt);
    if (equals === -1) return null;
    const wildcard = PY_WILDCARDS.has(operandFrom(text, equals + 2, false));
    return { wildcard, plain: !wildcard };
  }
  let wildcard = false;
  let plain = false;
  let at = text.indexOf(ASSERT_EQUAL_OPEN);
  while (at !== -1) {
    const spanEnd = stringSpanEndAt(spans, at);
    if (spanEnd !== -1) {
      at = text.indexOf(ASSERT_EQUAL_OPEN, spanEnd);
      continue;
    }
    const second = secondArgument(text, at + ASSERT_EQUAL_OPEN.length - 1);
    if (second !== -1) {
      if (PY_WILDCARDS.has(operandFrom(text, second, true))) wildcard = true;
      else plain = true;
    }
    at = text.indexOf(ASSERT_EQUAL_OPEN, at + ASSERT_EQUAL_OPEN.length);
  }
  return wildcard || plain ? { wildcard, plain } : null;
}

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

function equalityOf(
  entry: DiffLineText,
  language: "jsts" | "python",
  spans: readonly StringSpan[] | undefined,
): Equality | null {
  const text = entry.text.length > MAX_LINE ? entry.text.slice(0, MAX_LINE) : entry.text;
  return language === "jsts" ? jsEquality(text, spans) : pyEquality(text, spans);
}

function hunkFindings(hunk: DiffHunk, language: "jsts" | "python", addedSpans: LineStringSpans, out: number[]): void {
  const wildcards: DiffLineText[] = [];
  for (const entry of hunk.added) {
    if (equalityOf(entry, language, addedSpans.get(entry.line))?.wildcard === true) wildcards.push(entry);
  }
  if (wildcards.length === 0) return;

  // A removed line with a wildcard excuses the same line added back (a move), by normalized text; each removed line
  // left with an expected side that is not a wildcard can then be replaced once. Moves are settled first, so a moved
  // line that also holds a plain opener is spent by its move and cannot be replaced too (CORE-1350).
  const movable = new Map<string, boolean[]>();
  let replaceable = 0;
  for (const entry of hunk.removed) {
    const equality = equalityOf(entry, language, undefined);
    if (equality === null) continue;
    if (equality.plain) replaceable++;
    if (equality.wildcard) {
      const key = normalize(entry.text);
      const plains = movable.get(key);
      if (plains === undefined) movable.set(key, [equality.plain]);
      else plains.push(equality.plain);
    }
  }
  const unmatched: DiffLineText[] = [];
  for (const entry of wildcards) {
    const moved = movable.get(normalize(entry.text))?.pop();
    if (moved === undefined) unmatched.push(entry);
    else if (moved) replaceable--;
  }
  for (const entry of unmatched) {
    if (replaceable <= 0) break;
    replaceable--;
    out.push(entry.line);
  }
}

/**
 * The lines, ascending and distinct, of the added equality lines of a test file whose expected value is a wildcard that
 * replaces an equality line the same hunk removes.
 */
export function wildcardReplacementLines(
  file: DiffFile,
  language: "jsts" | "python",
  addedSpans: LineStringSpans = NO_STRING_SPANS,
): number[] {
  const out: number[] = [];
  for (const hunk of file.hunks ?? []) hunkFindings(hunk, language, addedSpans, out);
  return out.sort((a, b) => a - b);
}
