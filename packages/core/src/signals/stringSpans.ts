import type { DiffLineText } from "../diff/unified.js";

/**
 * The string and template-literal column spans TI17 skips on added lines (CORE-1350).
 *
 * A span is only ever taken from a reading of the whole head file that follows the language as its runtime reads it:
 * the TypeScript parser's `verbatim` ranges for a JS/TS test file that parsed with no syntax error and holds none of
 * Node's HTML-like comments (`projectRangesToLines`, `testPairs.ts`), and a Python lexer over the
 * head text that follows CPython's string rules, f-strings, t-strings and format specifications included
 * (`pythonStringSpans`). A file the reading cannot settle (no head text, a syntax error, a lone carriage return, a
 * non-UTF-8 encoding declaration, a nesting past `MAX_PY_NESTING`) has no reading (`undefined`), and a line whose head text is not the diff's text gets
 * no span: TI17 then reads those lines whole, as it did before CORE-1350. A reader of kept diff lines alone cannot know whether a hunk
 * starts inside a string, nor tell a regular expression or JSX text from code, so none is used: skipping on a guess
 * could hide a real assertion, while reading a string only risks a false positive.
 */

/** A half-open `[start, end)` column range on one line that lies inside a string or template literal. */
export type StringSpan = readonly [start: number, end: number];

/** 1-based line number to its sorted, disjoint string/template-literal spans (lines with none omitted). */
export type LineStringSpans = ReadonlyMap<number, readonly StringSpan[]>;

/** No spans: every column is read as code. */
export const NO_STRING_SPANS: LineStringSpans = new Map();

/** The most characters of a line that spans cover (the diff reader's kept-line cap, `MAX_KEPT_LINE_CHARS`). */
const MAX_LINE = 400;

/** The deepest string and replacement-field nesting the Python lexer follows; a deeper file gets no span at all. */
export const MAX_PY_NESTING = 64;

/**
 * If `index` lies inside a span `[start, end)` of `spans`, returns `end`; otherwise `-1`. `spans` must be sorted and
 * disjoint. Runs in O(log n) time.
 */
export function stringSpanEndAt(spans: readonly StringSpan[] | undefined, index: number): number {
  if (spans === undefined || spans.length === 0) return -1;
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const span = spans[mid] as StringSpan;
    if (index < span[0]) high = mid - 1;
    else if (index >= span[1]) low = mid + 1;
    else return span[1];
  }
  return -1;
}

function firstInk(text: string): number {
  let i = 0;
  while (i < text.length && (text.charAt(i) === " " || text.charAt(i) === "\t")) i++;
  return i;
}

/** Whether the line's first character after leading spaces and tabs lies inside a span. */
export function startsInSpan(spans: readonly StringSpan[] | undefined, text: string): boolean {
  const at = firstInk(text);
  return at < text.length && stringSpanEndAt(spans, at) !== -1;
}

/** Whether every character of the line other than a space, a tab or a carriage return lies inside a span. */
export function wholeLineInSpans(spans: readonly StringSpan[] | undefined, text: string): boolean {
  if (spans === undefined || spans.length === 0) return false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === " " || c === "\t" || c === "\r") continue;
    const end = stringSpanEndAt(spans, i);
    if (end === -1) return false;
    i = end - 1;
  }
  return true;
}

const stripCr = (text: string): string => (text.endsWith("\r") ? text.slice(0, -1) : text);

/**
 * Whether the diff's kept text of an added line is the head line `headLine` (the line without its `\n` and a final
 * `\r`), cut as the diff reader cuts it. A line that differs (another decoding, another cut) gets no span.
 */
function sameLine(headLine: string, kept: string): boolean {
  const head = headLine.length > MAX_LINE ? headLine.slice(0, MAX_LINE) : headLine;
  return head === kept || stripCr(head) === stripCr(kept);
}

function keptByLine(added: readonly DiffLineText[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const entry of added) out.set(entry.line, entry.text);
  return out;
}

/**
 * Projects sorted, disjoint file-offset ranges (`[start, end)`, the TypeScript parser's `verbatim` string and
 * template-literal token ranges) onto the 1-based `\n` lines of `text` that `added` holds, clipped to the first 400
 * characters. A line whose head text is not its kept diff text gets no span; ranges that are not sorted and disjoint
 * give none at all. One linear pass over `text` and `ranges`.
 */
export function projectRangesToLines(
  text: string,
  ranges: readonly (readonly [number, number])[],
  added: readonly DiffLineText[],
): LineStringSpans {
  const result = new Map<number, StringSpan[]>();
  if (added.length === 0 || ranges.length === 0) return result;
  let prevEnd = 0;
  for (const r of ranges) {
    if (r[0] < prevEnd || r[1] < r[0]) return new Map();
    prevEnd = r[1];
  }
  const kept = keptByLine(added);

  let rangeIdx = 0;
  let lineNo = 1;
  let lineStart = 0;
  const n = text.length;
  while (lineStart <= n && rangeIdx < ranges.length) {
    let nl = text.indexOf("\n", lineStart);
    if (nl === -1) nl = n;
    while (rangeIdx < ranges.length && (ranges[rangeIdx] as readonly [number, number])[1] <= lineStart) rangeIdx++;
    const keptText = kept.get(lineNo);
    if (keptText !== undefined && rangeIdx < ranges.length) {
      const lineEnd = nl > lineStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      if (sameLine(text.slice(lineStart, lineEnd), keptText)) {
        const limit = Math.min(lineEnd, lineStart + MAX_LINE);
        const lineSpans: StringSpan[] = [];
        for (let k = rangeIdx; k < ranges.length; k++) {
          const range = ranges[k] as readonly [number, number];
          if (range[0] >= limit) break;
          const s = Math.max(range[0], lineStart) - lineStart;
          const e = Math.min(range[1], limit) - lineStart;
          if (e > s) lineSpans.push([s, e]);
        }
        if (lineSpans.length > 0) result.set(lineNo, lineSpans);
      }
    }
    if (nl >= n) break;
    lineStart = nl + 1;
    lineNo++;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// The Python lexer.

/** Inside the text of a string: `fmt` for an f-string or a t-string, whose `{` opens a replacement field. */
interface PyString {
  kind: "string";
  quote: string;
  triple: boolean;
  fmt: boolean;
}

/**
 * Inside a replacement field of an f-string or t-string whose quote is `quote`: code with `depth` open brackets, or,
 * after a `:` at depth 0, the field's format specification (`spec`), which is text whose `{` opens a nested field.
 */
interface PyField {
  kind: "field";
  quote: string;
  triple: boolean;
  depth: number;
  spec: boolean;
}

type PyContext = PyString | PyField;

/** A character of a Python name. U+FEFF is not one: CPython drops a leading byte order mark, so `f"` after it is a prefix. */
const isPyWordChar = (c: string): boolean =>
  (c >= "a" && c <= "z") ||
  (c >= "A" && c <= "Z") ||
  (c >= "0" && c <= "9") ||
  c === "_" ||
  (c > "\u007f" && c !== "\uFEFF");

const isAsciiLetter = (c: string): boolean => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");

/** The string prefixes of one or two letters, folded to lowercase; `f` and `t` make a formatted string. */
const PY_PREFIXES = new Set(["r", "u", "b", "f", "t", "rb", "br", "rf", "fr", "rt", "tr"]);

/** The string a quote at `at` (or a prefix starting at `at` and then a quote) opens, or null. */
function pyStringOpen(line: string, at: number): { context: PyString; afterOpen: number } | null {
  let quoteAt = at;
  let prefix = "";
  const first = line.charAt(at);
  if (first !== "'" && first !== '"') {
    if (!isAsciiLetter(first) || (at > 0 && isPyWordChar(line.charAt(at - 1)))) return null;
    let k = at;
    while (k < line.length && k - at < 2 && isAsciiLetter(line.charAt(k))) k++;
    if (line.charAt(k) !== "'" && line.charAt(k) !== '"') return null;
    prefix = line.slice(at, k).toLowerCase();
    if (!PY_PREFIXES.has(prefix)) return null;
    quoteAt = k;
  }
  const quote = line.charAt(quoteAt);
  const triple = line.charAt(quoteAt + 1) === quote && line.charAt(quoteAt + 2) === quote;
  const fmt = prefix.includes("f") || prefix.includes("t");
  return { context: { kind: "string", quote, triple, fmt }, afterOpen: quoteAt + (triple ? 3 : 1) };
}

/** Whether the quote of `context` closes at `i` (three of them for a triple-quoted string). */
function closesAt(line: string, i: number, context: { quote: string; triple: boolean }): boolean {
  if (line.charAt(i) !== context.quote) return false;
  return !context.triple || (line.charAt(i + 1) === context.quote && line.charAt(i + 2) === context.quote);
}

/** Whether the context reads text (a string, or a field's format specification) rather than code. */
const readsText = (context: PyContext | undefined): boolean =>
  context !== undefined && (context.kind === "string" || (context.kind === "field" && context.spec));

/**
 * Lexes one line, updating `stack` (the contexts still open at its end), and returns its text spans, or null past the
 * nesting bound.
 */
function lexPythonLine(line: string, stack: PyContext[]): StringSpan[] | null {
  const spans: StringSpan[] = [];
  let spanStart = readsText(stack[stack.length - 1]) ? 0 : -1;
  const sync = (at: number): void => {
    const inText = readsText(stack[stack.length - 1]);
    if (inText && spanStart === -1) spanStart = at;
    else if (!inText && spanStart !== -1) {
      if (at > spanStart) spans.push([spanStart, at]);
      spanStart = -1;
    }
  };
  let escapedEol = false;
  let i = 0;
  while (i < line.length) {
    const top = stack[stack.length - 1];
    const c = line.charAt(i);
    if (top !== undefined && top.kind === "string") {
      if (c === "\\" && top.fmt && (line.charAt(i + 1) === "{" || line.charAt(i + 1) === "}")) {
        // A backslash does not escape a brace of an f- or t-string: `f'\{x}'` still opens a field.
        i++;
      } else if (c === "\\") {
        if (i + 1 < line.length) i += 2;
        else {
          escapedEol = true;
          i++;
        }
      } else if (top.fmt && (c === "{" || c === "}") && line.charAt(i + 1) === c) {
        i += 2;
      } else if (top.fmt && c === "{") {
        if (stack.length >= MAX_PY_NESTING) return null;
        stack.push({ kind: "field", quote: top.quote, triple: top.triple, depth: 0, spec: false });
        i++;
        sync(i);
      } else if (closesAt(line, i, top)) {
        i += top.triple ? 3 : 1;
        stack.pop();
        sync(i);
      } else {
        i++;
      }
      continue;
    }
    if (top?.spec) {
      // A format specification: text, where `{` opens a nested field and `}` closes this one.
      if (c === "\\") {
        const next = line.charAt(i + 1);
        i += i + 1 < line.length && next !== "{" && next !== "}" ? 2 : 1;
      } else if (c === "{") {
        if (stack.length >= MAX_PY_NESTING) return null;
        stack.push({ kind: "field", quote: top.quote, triple: top.triple, depth: 0, spec: false });
        i++;
        sync(i);
      } else if (c === "}") {
        stack.pop();
        i++;
        sync(i);
      } else if (closesAt(line, i, top)) {
        // The enclosing string's own quote ends it here: drop the field and the string.
        stack.pop();
        if (stack[stack.length - 1]?.kind === "string") stack.pop();
        i += top.triple ? 3 : 1;
        sync(i);
      } else {
        i++;
      }
      continue;
    }
    // Code: the top level, or a replacement field's expression.
    if (c === "#") break;
    if (top !== undefined) {
      if (c === "(" || c === "[" || c === "{") {
        top.depth++;
        i++;
        continue;
      }
      if (c === ")" || c === "]") {
        if (top.depth > 0) top.depth--;
        i++;
        continue;
      }
      if (c === "}") {
        if (top.depth > 0) top.depth--;
        else {
          stack.pop();
          sync(i);
        }
        i++;
        continue;
      }
      if (c === ":" && top.depth === 0) {
        top.spec = true;
        i++;
        sync(i);
        continue;
      }
    }
    const opened = pyStringOpen(line, i);
    if (opened !== null) {
      if (stack.length >= MAX_PY_NESTING) return null;
      stack.push(opened.context);
      sync(i);
      i = opened.afterOpen;
      continue;
    }
    i++;
  }
  if (spanStart !== -1 && line.length > spanStart) spans.push([spanStart, line.length]);
  // A single-quoted string still open at the end of a line without a backslash is a syntax error, so the file does not
  // run; closing it lets the lexer go on with the rest of the file.
  const last = stack[stack.length - 1];
  if (last !== undefined && last.kind === "string" && !last.triple && !escapedEol) stack.pop();
  return spans;
}

/** A carriage return not followed by a line feed: CPython ends a line there, the lines of `text` do not. */
const LONE_CR = /\r(?!\n)/;

/** PEP 263's encoding declaration, read on one of the first two lines. */
const CODING_COOKIE = /^[ \t\f]*#[^\r\n]*?coding[:=][ \t]*([-\w.]+)/;

/** The encodings under which every ASCII character, quotes and backslashes included, is itself. */
const ASCII_SAFE_ENCODINGS = new Set([
  "utf-8",
  "utf8",
  "utf-8-sig",
  "ascii",
  "us-ascii",
  "latin-1",
  "latin1",
  "iso-8859-1",
  "iso8859-1",
]);

/**
 * Whether the first two lines, read whole as CPython reads them, declare a source encoding (PEP 263) other than UTF-8,
 * ASCII or Latin-1: under one such as UTF-7, CPython decodes other bytes (`+ACc-`) as a quote, so the text read here is
 * not what runs. `CODING_COOKIE` is anchored at the line's start, so each line is matched once, in linear time.
 */
function declaresOtherEncoding(text: string): boolean {
  const firstEnd = text.indexOf("\n");
  const first = firstEnd === -1 ? text : text.slice(0, firstEnd);
  const secondEnd = firstEnd === -1 ? -1 : text.indexOf("\n", firstEnd + 1);
  const second = firstEnd === -1 ? "" : text.slice(firstEnd + 1, secondEnd === -1 ? text.length : secondEnd);
  for (const line of [first, second]) {
    const match = CODING_COOKIE.exec(line);
    if (match !== null && !ASCII_SAFE_ENCODINGS.has((match[1] as string).toLowerCase().replace(/_/g, "-"))) return true;
  }
  return false;
}

/**
 * The string spans of the added lines `added` of a Python file whose whole head text is `text`: one linear pass over
 * the text from its first line, following single, double, triple-quoted, raw, byte, f- and t-strings, nested
 * replacement fields and their format specifications. Spans are kept only for added lines whose head text is their
 * kept diff text, clipped to the first 400 characters. A file whose lines CPython would split otherwise (a carriage
 * return alone), whose bytes it would decode otherwise (an encoding declaration other than UTF-8, ASCII or Latin-1), or
 * that is nested past `MAX_PY_NESTING` is not read: `undefined`, as for a file with no head text.
 */
export function pythonStringSpans(text: string, added: readonly DiffLineText[]): LineStringSpans | undefined {
  const result = new Map<number, StringSpan[]>();
  if (added.length === 0) return result;
  if (LONE_CR.test(text) || declaresOtherEncoding(text)) return undefined;
  const kept = keptByLine(added);
  const stack: PyContext[] = [];
  let lineNo = 1;
  let lineStart = 0;
  const n = text.length;
  while (lineStart <= n) {
    let nl = text.indexOf("\n", lineStart);
    if (nl === -1) nl = n;
    const lineEnd = nl > lineStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const line = text.slice(lineStart, lineEnd);
    const spans = lexPythonLine(line, stack);
    if (spans === null) return undefined;
    const keptText = kept.get(lineNo);
    if (keptText !== undefined && spans.length > 0 && sameLine(line, keptText)) {
      const clipped: StringSpan[] = [];
      for (const [s, e] of spans) {
        const end = Math.min(e, MAX_LINE);
        if (end > s) clipped.push([s, end]);
      }
      if (clipped.length > 0) result.set(lineNo, clipped);
    }
    if (nl >= n) break;
    lineStart = nl + 1;
    lineNo++;
  }
  return result;
}
