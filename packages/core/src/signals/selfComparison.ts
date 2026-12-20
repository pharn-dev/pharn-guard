import type { DiffFile, DiffLineText } from "../diff/unified.js";
import type { SelfComparisonRecord } from "../testIndex/selfComparison.js";
import { ASSERT_WORD, isBlank, isWordChar, skipBlanks, wordEnd } from "./alwaysTrue.js";
import type { TailTriggerTable } from "./tailTriggers.js";

/**
 * The expression-compared-with-itself detector behind TI17.
 *
 * Two paths decide, by file:
 *
 * 1. Indexed files (`newSelfComparisonLines`): for every JS/TS or Python test file the test index parsed on both sides
 *    (or at head for an added file), the AST records (`testIndex/selfComparison.ts` and `pythonIndexScript.ts`) decide.
 *    They compare expressions by structure (ignoring whitespace, comments, grouping parentheses, trailing commas, and
 *    TypeScript type wrappers) across single-line and multi-line assertions, including calls (`sub(3, 2)`).
 * 2. Unindexed files (`selfComparisonLines`): diff-only fallback (compare-API diff, `pr-number` mode, shallow checkout,
 *    refused/dropped file, or direct calls without `touched`). Reads single kept lines (at most 400 characters) for
 *    `expect(E1).toBe|toEqual|toStrictEqual|to.equal|to.eql|to.deep.equal(E2)`, `assert.strictEqual|deepStrictEqual|
 *    equal|deepEqual(E1, E2)`, Python `assert E1 == E2` / `assert E1 is E2`, and unittest `assertEqual|assertEquals|
 *    assertIs(E1, E2)`. Operands may hold balanced calls, brackets, grouping parentheses, and inline JS block comments;
 *    bare scalar literals (left to TI06) and mutating operators (`++`, `--`, assignment `=`, walrus `:=`) are refused.
 */

/** The most characters of a kept line that are read (the diff reader already cuts lines at 400). */
const MAX_LINE = 400;

/** The openers, built from parts so this file holds them only as data. */
const EXPECT_OPEN = ["expect", "("].join("");
export const ASSERT_EQUAL_OPEN = ["assertEqual", "("].join("");
const ASSERT_IS_OPEN = ["assertIs", "("].join("");
const ASSERT_EQUALS_OPEN = ["assertEquals", "("].join("");
const JS_ASSERT_OPENS: readonly string[] = ["strictEqual", "deepStrictEqual", "equal", "deepEqual"].map((m) =>
  ["assert", ".", m, "("].join(""),
);
const JS_MATCHERS = [".toBe(", ".toEqual(", ".toStrictEqual(", ".to.equal(", ".to.eql(", ".to.deep.equal("] as const;

/**
 * The openers above, for the diff reader's tail scan (`../diff/tailScan.ts`): matched as substrings, as `openerHit`
 * finds them, and the Python `assert` word `pythonAssertHit` reads. A matcher needs `expect(` on the line, so the
 * matchers are left out.
 */
export const SELF_COMPARISON_TAIL_TRIGGERS: readonly TailTriggerTable[] = [
  {
    files: "test",
    languages: ["jsts"],
    match: "substring",
    foldCase: false,
    spellings: [EXPECT_OPEN, ...JS_ASSERT_OPENS],
  },
  {
    files: "test",
    languages: ["python"],
    match: "substring",
    foldCase: false,
    spellings: [ASSERT_EQUAL_OPEN, ASSERT_IS_OPEN, ASSERT_EQUALS_OPEN],
  },
  { files: "test", languages: ["python"], match: "atoms", foldCase: false, spellings: [ASSERT_WORD] },
];

const JS_LITERALS: ReadonlySet<string> = new Set(["true", "false", "null", "undefined"]);
const PY_LITERALS: ReadonlySet<string> = new Set(["True", "False", "None"]);
const REFUSED_OPS: ReadonlySet<string> = new Set([
  "++",
  "--",
  ":=",
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "**=",
  "&&=",
  "||=",
  "??=",
  "&=",
  "|=",
  "^=",
  "<<=",
  ">>=",
  ">>>=",
]);
const REFUSED_WORDS_JS: ReadonlySet<string> = new Set(["delete", "yield"]);
const REFUSED_WORDS_PY: ReadonlySet<string> = new Set(["yield", "lambda"]);

const MULTI_OPS = [
  "===",
  "!==",
  ">>>=",
  "<<=",
  ">>=",
  "**=",
  "&&=",
  "||=",
  "??=",
  "==",
  "!=",
  "<=",
  ">=",
  "=>",
  "?.",
  "++",
  "--",
  ":=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "**",
  "//",
  "&&",
  "||",
  "??",
] as const;

type Language = "jsts" | "python";

interface Operand {
  /** The index of the first character not consumed, never less than where the read began. */
  end: number;
  /** The canonical operand key; null when none was read or it is refused. */
  key: string | null;
}

interface Attempt {
  hit: boolean;
  /** The furthest index the attempt reached. */
  end: number;
}

interface FallbackToken {
  kind: "word" | "num" | "str" | "punct";
  text: string;
}

const isDigit = (c: string): boolean => c >= "0" && c <= "9";

/** Whether `sorted` (ascending) holds any integer in `[low, high]`. */
function hasInRange(sorted: readonly number[], low: number, high: number): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = sorted[mid] as number;
    if (val < low) lo = mid + 1;
    else if (val > high) hi = mid - 1;
    else return true;
  }
  return false;
}

/**
 * The head start lines, ascending and distinct, of self-comparison assertions that the change adds, from the test
 * index's AST records: for each canonical key, the excess of head records over base records, preferring records whose
 * `[line, endLine]` span overlaps an added line of the diff, then the earliest start line.
 */
export function newSelfComparisonLines(
  base: readonly SelfComparisonRecord[],
  head: readonly SelfComparisonRecord[],
  file: DiffFile,
): number[] {
  if (head.length === 0) return [];
  const baseCounts = new Map<string, number>();
  for (const record of base) baseCounts.set(record.key, (baseCounts.get(record.key) ?? 0) + 1);
  const byKey = new Map<string, SelfComparisonRecord[]>();
  for (const record of head) {
    const list = byKey.get(record.key);
    if (list === undefined) byKey.set(record.key, [record]);
    else list.push(record);
  }
  const addedSet = new Set<number>();
  for (const hunk of file.hunks ?? []) {
    for (const entry of hunk.added) addedSet.add(entry.line);
  }
  const addedSorted = [...addedSet].sort((a, b) => a - b);
  const lines = new Set<number>();
  for (const [key, records] of byKey) {
    const excess = records.length - (baseCounts.get(key) ?? 0);
    if (excess <= 0) continue;
    const ranked = [...records].sort(
      (a, b) =>
        Number(hasInRange(addedSorted, b.line, b.endLine)) - Number(hasInRange(addedSorted, a.line, a.endLine)) ||
        a.line - b.line,
    );
    for (const record of ranked.slice(0, excess)) lines.add(record.line);
  }
  return [...lines].sort((a, b) => a - b);
}

/** Tokenizes one single-line operand slice, skipping blanks and JS block comments. Returns null if malformed/refused. */
function tokenizeOperand(raw: string, language: Language): FallbackToken[] | null {
  const tokens: FallbackToken[] = [];
  const refusedWords = language === "jsts" ? REFUSED_WORDS_JS : REFUSED_WORDS_PY;
  let i = 0;
  while (i < raw.length) {
    const c = raw.charAt(i);
    if (isBlank(c)) {
      i++;
      continue;
    }
    if (language === "jsts" && c === "/" && raw.charAt(i + 1) === "*") {
      const close = raw.indexOf("*/", i + 2);
      if (close === -1) return null;
      i = close + 2;
      continue;
    }
    if (language === "jsts" && c === "/" && raw.charAt(i + 1) === "/") break;
    if (language === "python" && c === "#") break;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < raw.length) {
        const ch = raw.charAt(j);
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === c) break;
        j++;
      }
      if (j >= raw.length) return null;
      const inner = raw.slice(i + 1, j);
      tokens.push({ kind: "str", text: JSON.stringify(inner) });
      i = j + 1;
      continue;
    }
    if (c === "`") return null;
    if (isDigit(c)) {
      let j = i;
      while (j < raw.length && (isWordChar(raw.charAt(j)) || raw.charAt(j) === ".")) j++;
      const text = raw.slice(i, j).replace(/_/g, "");
      const num = Number(text);
      tokens.push({ kind: "num", text: Number.isFinite(num) ? String(num) : text });
      i = j;
      continue;
    }
    if (isWordChar(c)) {
      const end = wordEnd(raw, i);
      const word = raw.slice(i, end);
      if (refusedWords.has(word)) return null;
      tokens.push({ kind: "word", text: word });
      i = end;
      continue;
    }
    const multi = MULTI_OPS.find((op) => raw.startsWith(op, i));
    if (multi !== undefined) {
      if (REFUSED_OPS.has(multi)) return null;
      tokens.push({ kind: "punct", text: multi });
      i += multi.length;
      continue;
    }
    if (REFUSED_OPS.has(c)) return null;
    tokens.push({ kind: "punct", text: c });
    i++;
  }
  return tokens;
}

/** Whether `prev` can immediately precede a call's `(` (so that `(` is a call, not a grouping parenthesis). */
function canBeCalleeEnd(prev: FallbackToken | undefined): boolean {
  if (prev === undefined) return false;
  if (prev.kind === "word") return prev.text !== "return" && prev.text !== "typeof" && prev.text !== "await";
  return prev.kind === "punct" && (prev.text === ")" || prev.text === "]" || prev.text === "}");
}

/** Strips grouping parentheses (preserving call parentheses and Python tuples) from a balanced token list. */
function stripGroupingParens(tokens: FallbackToken[], language: Language): FallbackToken[] | null {
  const drop = new Array<boolean>(tokens.length).fill(false);
  const stack: { open: number; isCall: boolean; hasComma: boolean; innerCount: number }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as FallbackToken;
    const top = stack[stack.length - 1];
    if (tok.kind === "punct" && tok.text === "(") {
      if (top !== undefined) top.innerCount++;
      stack.push({ open: i, isCall: canBeCalleeEnd(tokens[i - 1]), hasComma: false, innerCount: 0 });
    } else if (tok.kind === "punct" && tok.text === ")") {
      const frame = stack.pop();
      if (frame === undefined) return null;
      if (!frame.isCall && frame.innerCount > 0 && !(language === "python" && frame.hasComma)) {
        drop[frame.open] = true;
        drop[i] = true;
      }
    } else if (tok.kind === "punct" && tok.text === ",") {
      if (top !== undefined) top.hasComma = true;
    } else if (top !== undefined) {
      top.innerCount++;
    }
  }
  if (stack.length > 0) return null;
  const out: FallbackToken[] = [];
  for (let i = 0; i < tokens.length; i++) if (!drop[i]) out.push(tokens[i] as FallbackToken);
  return out;
}

/** Whether the stripped token list is a bare scalar literal (left to TI06). */
function isBareScalarTokens(tokens: readonly FallbackToken[], language: Language): boolean {
  const literals = language === "jsts" ? JS_LITERALS : PY_LITERALS;
  if (tokens.length === 1) {
    const only = tokens[0] as FallbackToken;
    return only.kind === "num" || only.kind === "str" || (only.kind === "word" && literals.has(only.text));
  }
  if (tokens.length === 2) {
    const first = tokens[0] as FallbackToken;
    const second = tokens[1] as FallbackToken;
    return first.kind === "punct" && (first.text === "-" || first.text === "+") && second.kind === "num";
  }
  return false;
}

/** Canonical key of a single-line operand slice, or null when empty, bare literal, or refused. */
function canonicalFallbackKey(raw: string, language: Language): string | null {
  const tokenized = tokenizeOperand(raw, language);
  if (tokenized === null || tokenized.length === 0) return null;
  const stripped = stripGroupingParens(tokenized, language);
  if (stripped === null || stripped.length === 0 || isBareScalarTokens(stripped, language)) return null;
  let out = "";
  for (let i = 0; i < stripped.length; i++) {
    const tok = stripped[i] as FallbackToken;
    const prev = stripped[i - 1];
    if (prev !== undefined && prev.kind === "word" && (tok.kind === "word" || tok.kind === "num")) {
      out += " ";
    }
    out += tok.text;
  }
  return out;
}

/**
 * Reads one balanced single-line operand starting at `from` up to a top-level delimiter in `stops` (or, when
 * `stopAtPyOp` is true, up to top-level `==` or word `is`). Tracks nested `()`, `[]`, `{}`, quotes, and JS block
 * comments.
 */
function readOperand(
  text: string,
  from: number,
  language: Language,
  stops: ReadonlySet<string>,
  stopAtPyOp = false,
): Operand {
  const start = skipBlanks(text, from);
  let i = start;
  let depth = 0;
  let quote = "";
  while (i < text.length) {
    const c = text.charAt(i);
    if (quote !== "") {
      if (c === "\\") i += 2;
      else {
        if (c === quote) quote = "";
        i++;
      }
      continue;
    }
    if (language === "jsts" && c === "/" && text.charAt(i + 1) === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close === -1) return { end: text.length, key: null };
      i = close + 2;
      continue;
    }
    if (language === "jsts" && c === "/" && text.charAt(i + 1) === "/") break;
    if (language === "python" && c === "#") break;
    if (c === '"' || c === "'") {
      quote = c;
      i++;
      continue;
    }
    if (c === "`") return { end: i + 1, key: null };
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) {
        if (stops.has(c)) break;
        return { end: i, key: null };
      }
      depth--;
      i++;
      continue;
    }
    if (depth === 0) {
      if (stops.has(c)) break;
      if (stopAtPyOp) {
        if (c === "=" && text.charAt(i + 1) === "=" && text.charAt(i + 2) !== "=") break;
        if (
          c === "i" &&
          text.charAt(i + 1) === "s" &&
          isBlank(text.charAt(i + 2)) &&
          i > start &&
          isBlank(text.charAt(i - 1))
        ) {
          break;
        }
      }
    }
    i++;
  }
  if (quote !== "" || depth !== 0) return { end: i, key: null };
  const raw = text.slice(start, i).trim();
  if (raw === "") return { end: i, key: null };
  return { end: i, key: canonicalFallbackKey(raw, language) };
}

const STOP_CLOSE = new Set([")"]);
const STOP_COMMA_OR_CLOSE = new Set([",", ")"]);
const STOP_COMMA = new Set([","]);
const STOP_PY_END = new Set([",", "#"]);

/** One `expect(E1).toBe(E2)` read whose `(` ends at `from`, the index just after the opener. */
function jsAttempt(text: string, from: number): Attempt {
  const first = readOperand(text, from, "jsts", STOP_CLOSE);
  if (first.key === null) return { hit: false, end: first.end };
  let k = skipBlanks(text, first.end);
  if (text.charAt(k) !== ")") return { hit: false, end: k };
  k++;
  const matcher = JS_MATCHERS.find((m) => text.startsWith(m, k));
  if (matcher === undefined) return { hit: false, end: k };
  const second = readOperand(text, k + matcher.length, "jsts", STOP_CLOSE);
  if (second.key === null) return { hit: false, end: second.end };
  k = skipBlanks(text, second.end);
  if (text.charAt(k) !== ")") return { hit: false, end: k };
  return { hit: first.key === second.key, end: k + 1 };
}

/** The attempt for one two-argument call `opener(E1, E2` whose `(` ends at `from`, in one language. */
function pairAttempt(language: Language): (text: string, from: number) => Attempt {
  return (text, from) => {
    const first = readOperand(text, from, language, STOP_COMMA);
    if (first.key === null) return { hit: false, end: first.end };
    let k = skipBlanks(text, first.end);
    if (text.charAt(k) !== ",") return { hit: false, end: k };
    const second = readOperand(text, k + 1, language, STOP_COMMA_OR_CLOSE);
    if (second.key === null) return { hit: false, end: second.end };
    k = skipBlanks(text, second.end);
    const after = text.charAt(k);
    return { hit: first.key === second.key && (after === ")" || after === ","), end: k + 1 };
  };
}

const jsPairAttempt = pairAttempt("jsts");
const pythonPairAttempt = pairAttempt("python");

/** Scans a line for an opener outside quoted strings; true at the first read that is a self-comparison. */
function openerHit(text: string, opener: string, attempt: (text: string, from: number) => Attempt): boolean {
  const length = opener.length;
  const firstChar = opener.charAt(0);
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === firstChar && text.startsWith(opener, i) && (i === 0 || !isWordChar(text.charAt(i - 1)))) {
      const result = attempt(text, i + length);
      if (result.hit) return true;
    }
  }
  return false;
}

/** `assert E1 == E2` or `assert E1 is E2` opening the line. */
function pythonAssertHit(text: string): boolean {
  const at = skipBlanks(text, 0);
  const wordAt = at + ASSERT_WORD.length;
  if (!text.startsWith(ASSERT_WORD, at) || !isBlank(text.charAt(wordAt))) return false;
  const first = readOperand(text, wordAt, "python", STOP_PY_END, true);
  if (first.key === null) return false;
  const k = skipBlanks(text, first.end);
  let operandsAt: number;
  if (text.startsWith("==", k)) {
    if (text.charAt(k + 2) === "=") return false;
    operandsAt = k + 2;
  } else if (text.startsWith("is", k) && isBlank(text.charAt(k + 2))) {
    const next = skipBlanks(text, k + 2);
    if (text.slice(next, wordEnd(text, next)) === "not") return false;
    operandsAt = k + 2;
  } else {
    return false;
  }
  const second = readOperand(text, operandsAt, "python", STOP_PY_END);
  if (second.key === null || second.key !== first.key) return false;
  const end = skipBlanks(text, second.end);
  if (end >= text.length) return true;
  const after = text.charAt(end);
  return after === "," || after === "#";
}

function isSelfComparison(entry: DiffLineText, language: Language): boolean {
  const text = entry.text.length > MAX_LINE ? entry.text.slice(0, MAX_LINE) : entry.text;
  if (language === "jsts") {
    return (
      openerHit(text, EXPECT_OPEN, jsAttempt) ||
      JS_ASSERT_OPENS.some((opener) => openerHit(text, opener, jsPairAttempt))
    );
  }
  return (
    pythonAssertHit(text) ||
    openerHit(text, ASSERT_EQUAL_OPEN, pythonPairAttempt) ||
    openerHit(text, ASSERT_IS_OPEN, pythonPairAttempt) ||
    openerHit(text, ASSERT_EQUALS_OPEN, pythonPairAttempt)
  );
}

const WHITE_SPACE = /\s/;

/**
 * The line's pairing key: its text with white space removed outside quoted strings (`'`, `"` and a backtick, with a
 * backslash escaping the next character inside one), so a re-indented or re-spaced line pairs with its removed copy
 * while `a["f x"]` and `a["fx"]` stay distinct. An unclosed quote keeps the rest of the line as written.
 */
function withoutWhiteSpace(text: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote !== "") {
      out += c;
      if (c === "\\" && i + 1 < text.length) {
        i++;
        out += text.charAt(i);
      } else if (c === quote) {
        quote = "";
      }
    } else if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
    } else if (!WHITE_SPACE.test(c)) {
      out += c;
    }
  }
  return out;
}

function cut(text: string): string {
  return text.length > MAX_LINE ? text.slice(0, MAX_LINE) : text;
}

/**
 * The lines, ascending and distinct, of the added lines of a test file that compare a value or expression with itself
 * and that no removed line of the same file repeats (white space outside quoted strings aside).
 */
export function selfComparisonLines(file: DiffFile, language: Language): number[] {
  const candidates: DiffLineText[] = [];
  for (const hunk of file.hunks ?? []) {
    for (const entry of hunk.added) if (isSelfComparison(entry, language)) candidates.push(entry);
  }
  if (candidates.length === 0) return [];

  const removed = new Map<string, number>();
  for (const hunk of file.hunks ?? []) {
    for (const entry of hunk.removed) {
      const key = withoutWhiteSpace(cut(entry.text));
      removed.set(key, (removed.get(key) ?? 0) + 1);
    }
  }
  const lines = new Set<number>();
  for (const entry of candidates) {
    const key = withoutWhiteSpace(cut(entry.text));
    const left = removed.get(key) ?? 0;
    if (left > 0) removed.set(key, left - 1);
    else lines.add(entry.line);
  }
  return [...lines].sort((a, b) => a - b);
}
