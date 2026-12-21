import type { DiffFile, DiffLineText } from "../diff/unified.js";
import type { SelfComparisonRecord } from "../testIndex/selfComparison.js";
import { ASSERT_WORD, isBlank, isWordChar, skipBlanks, wordEnd } from "./alwaysTrue.js";
import { type LineStringSpans, type StringSpan, stringSpanEndAt } from "./stringSpans.js";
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
 *    assertIs(E1, E2)`. Operands may hold balanced calls, brackets, grouping parentheses (stripped only around the whole
 *    operand or a single primary, so precedence is kept), Python keyword arguments, and inline JS block comments; bare
 *    scalar literals (left to TI06) and mutating operators (`++`, `--`, assignment `=`, walrus `:=`) are refused.
 *
 * Both paths read the identity forms (`toBe`, chai `to.equal`, `assert.strictEqual`, `assert.equal`, `assert(a === b)`,
 * Python `is` and `assertIs`) only on operands that cannot make a fresh value: `expect(make()).toBe(make())` and
 * `assert get_config() is get_config()` are honest identity tests (CORE-1245). The value forms read calls.
 */

/** The most characters of a kept line that are read (the diff reader already cuts lines at 400). */
const MAX_LINE = 400;

/** The openers, built from parts so this file holds them only as data. */
const EXPECT_OPEN = ["expect", "("].join("");
export const ASSERT_EQUAL_OPEN = ["assertEqual", "("].join("");
const ASSERT_IS_OPEN = ["assertIs", "("].join("");
const ASSERT_EQUALS_OPEN = ["assertEquals", "("].join("");
const jsAssertOpen = (method: string): string => ["assert", ".", method, "("].join("");
/** The `assert.*` openers that compare by identity (`Object.is` or `==`) and by value. */
const JS_ASSERT_IDENTITY_OPENS: readonly string[] = ["strictEqual", "equal"].map(jsAssertOpen);
const JS_ASSERT_VALUE_OPENS: readonly string[] = ["deepStrictEqual", "deepEqual"].map(jsAssertOpen);
const JS_ASSERT_OPENS: readonly string[] = [...JS_ASSERT_IDENTITY_OPENS, ...JS_ASSERT_VALUE_OPENS];
const JS_MATCHERS = [".toBe(", ".toEqual(", ".toStrictEqual(", ".to.equal(", ".to.eql(", ".to.deep.equal("] as const;
/** The matchers above that compare by identity. */
const JS_IDENTITY_MATCHERS: ReadonlySet<string> = new Set([".toBe(", ".to.equal("]);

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

const MULTI_OPS_LIST = [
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
/** The multi-character operators by length, longest first, so a lookup costs one slice and one set probe per length. */
const MULTI_OPS_BY_LENGTH: readonly (readonly [number, ReadonlySet<string>])[] = [4, 3, 2].map(
  (n) => [n, new Set<string>(MULTI_OPS_LIST.filter((op) => op.length === n))] as const,
);
/** The characters a multi-character operator can start with; brackets, commas and dots skip the lookup. */
const MULTI_OP_FIRST: ReadonlySet<string> = new Set(MULTI_OPS_LIST.map((op) => op.charAt(0)));
/** The longest multi-character operator at `i`, or undefined. */
function multiOpAt(raw: string, i: number): string | undefined {
  if (!MULTI_OP_FIRST.has(raw.charAt(i))) return undefined;
  for (const [n, ops] of MULTI_OPS_BY_LENGTH) {
    const slice = raw.slice(i, i + n);
    if (ops.has(slice)) return slice;
  }
  return undefined;
}

type Language = "jsts" | "python";

/**
 * One operand's slice of the line, found by a cheap character scan. It is canonicalized (tokenized, stripped) only once
 * the whole assertion around it has the right shape, so a line of failed or nested openers costs a scan, not a
 * tokenization, per opener.
 */
interface OperandSpan {
  /** The index of the first character not consumed, never less than where the read began. */
  end: number;
  /** The operand's trimmed text; null when none was read or it is unbalanced. */
  raw: string | null;
}

interface CanonicalOperand {
  /** The canonical operand key. */
  key: string;
  /**
   * Whether the operand can make a fresh value each time it is evaluated (a call, `new`, a literal object or array, a
   * function; in Python anything but a name, an attribute chain or a constant or name subscript). An identity form
   * (`toBe`, `strictEqual`, `is`, `assertIs`) on such an operand is not read (CORE-1245).
   */
  fresh: boolean;
}

const NO_OPERAND = (end: number): OperandSpan => ({ end, raw: null });

/**
 * Whether two scanned operands are the same canonical expression. With `identity`, an operand that can make a fresh
 * value is not read, so the pair is no hit.
 */
function sameOperands(first: string, second: string, language: Language, identity: boolean): boolean {
  const a = canonicalFallbackKey(first, language);
  if (a === null) return false;
  const b = canonicalFallbackKey(second, language);
  if (b === null || a.key !== b.key) return false;
  return !(identity && (a.fresh || b.fresh));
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
  /** The bracket depth so far: a Python `=` inside brackets is a keyword argument (`f(x=1)`), not an assignment. */
  let depth = 0;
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
    const multi = multiOpAt(raw, i);
    if (multi !== undefined) {
      if (REFUSED_OPS.has(multi)) return null;
      tokens.push({ kind: "punct", text: multi });
      i += multi.length;
      continue;
    }
    if (c === "=" && language === "python" && depth > 0) {
      tokens.push({ kind: "punct", text: c });
      i++;
      continue;
    }
    if (REFUSED_OPS.has(c)) return null;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    tokens.push({ kind: "punct", text: c });
    i++;
  }
  return tokens;
}

/**
 * Whether `prev` can immediately precede a call's `(` or an element access's `[` (so that `(` is a call, not a grouping
 * parenthesis, and `[` is an index, not an array literal). `?.` counts: `f?.(x)` is an optional call and `a?.[0]` an
 * optional index.
 */
function canBeCalleeEnd(prev: FallbackToken | undefined): boolean {
  if (prev === undefined) return false;
  if (prev.kind === "word") return prev.text !== "return" && prev.text !== "typeof" && prev.text !== "await";
  return prev.kind === "punct" && (prev.text === ")" || prev.text === "]" || prev.text === "}" || prev.text === "?.");
}

const OPEN_BRACKETS: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };
const CLOSE_BRACKETS: ReadonlySet<string> = new Set([")", "]", "}"]);
/** Words that are operators: a group holding one at its own level is not a single primary. */
const OPERATOR_WORDS_JS: ReadonlySet<string> = new Set([
  "typeof",
  "void",
  "delete",
  "await",
  "new",
  "in",
  "instanceof",
  "yield",
]);
const OPERATOR_WORDS_PY: ReadonlySet<string> = new Set([
  "not",
  "and",
  "or",
  "in",
  "is",
  "if",
  "else",
  "lambda",
  "await",
]);

const isPunct = (tok: FallbackToken | undefined, text: string): boolean =>
  tok !== undefined && tok.kind === "punct" && tok.text === text;

/** The index of each bracket's partner, or null when the brackets do not balance or pair up. */
function matchBrackets(tokens: readonly FallbackToken[]): number[] | null {
  const partner = new Array<number>(tokens.length).fill(-1);
  const opens: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as FallbackToken;
    if (tok.kind !== "punct") continue;
    if (OPEN_BRACKETS[tok.text] !== undefined) opens.push(i);
    else if (CLOSE_BRACKETS.has(tok.text)) {
      const open = opens.pop();
      if (open === undefined || OPEN_BRACKETS[(tokens[open] as FallbackToken).text] !== tok.text) return null;
      partner[open] = i;
      partner[i] = open;
    }
  }
  return opens.length > 0 ? null : partner;
}

/**
 * Whether the tokens strictly between `from` and `to` hold, at their own level (nested brackets skipped), only one
 * primary: words that are not operators, numbers, strings, `.`, `?.` and bracket groups. A comma or any other operator
 * there means the parentheses around them may set precedence, so they are kept.
 */
function isSinglePrimary(
  tokens: readonly FallbackToken[],
  partner: readonly number[],
  from: number,
  to: number,
  language: Language,
): boolean {
  const operatorWords = language === "jsts" ? OPERATOR_WORDS_JS : OPERATOR_WORDS_PY;
  for (let k = from + 1; k < to; k++) {
    const tok = tokens[k] as FallbackToken;
    if (tok.kind === "punct") {
      if (OPEN_BRACKETS[tok.text] !== undefined) {
        k = partner[k] as number;
        continue;
      }
      if (tok.text !== "." && tok.text !== "?.") return false;
    } else if (tok.kind === "word" && operatorWords.has(tok.text)) {
      return false;
    }
  }
  return true;
}

/** Whether the group `(`…`)` from `from` to `to` holds a comma at its own level (a Python tuple, a JS comma operator). */
function hasOwnComma(tokens: readonly FallbackToken[], partner: readonly number[], from: number, to: number): boolean {
  for (let k = from + 1; k < to; k++) {
    const tok = tokens[k] as FallbackToken;
    if (tok.kind === "punct" && OPEN_BRACKETS[tok.text] !== undefined) k = partner[k] as number;
    else if (isPunct(tok, ",")) return true;
  }
  return false;
}

/**
 * Strips grouping parentheses from a balanced token list without changing what it means: parentheses around the whole
 * operand, repeatedly, and an inner pair only around a single primary (`sub((3), (2))`, `(a.b)[0]`). A pair whose own
 * level holds an operator is kept, so `(a + b) * c` and `a + b * c` stay distinct. Call parentheses and Python tuples
 * are never stripped. Null when the brackets do not balance.
 */
function stripGroupingParens(tokens: FallbackToken[], language: Language): FallbackToken[] | null {
  const partner = matchBrackets(tokens);
  if (partner === null) return null;
  let lo = 0;
  let hi = tokens.length - 1;
  while (
    lo < hi &&
    isPunct(tokens[lo], "(") &&
    partner[lo] === hi &&
    !(language === "python" && hasOwnComma(tokens, partner, lo, hi))
  ) {
    lo++;
    hi--;
  }
  const drop = new Array<boolean>(tokens.length).fill(false);
  for (let i = lo; i <= hi; i++) {
    if (!isPunct(tokens[i], "(")) continue;
    const close = partner[i] as number;
    if (close - i <= 1) continue;
    if (i > lo && canBeCalleeEnd(tokens[i - 1])) continue;
    if (language === "python" && hasOwnComma(tokens, partner, i, close)) continue;
    if (!isSinglePrimary(tokens, partner, i, close, language)) continue;
    drop[i] = true;
    drop[close] = true;
  }
  const out: FallbackToken[] = [];
  for (let i = lo; i <= hi; i++) if (!drop[i]) out.push(tokens[i] as FallbackToken);
  return out;
}

/**
 * Whether a stripped operand can make a fresh value each time (see `CanonicalOperand.fresh`). JS: a call (a `(` after a
 * callee end, `?.(` included), `new`, `function`, `class`, `=>`, an object literal or an array literal (a `[` not after a callee end). Python:
 * anything but a name followed by `.name` and `[key]` links, where a key is one word, number or string.
 */
function holdsFreshTokens(tokens: readonly FallbackToken[], language: Language): boolean {
  if (language === "jsts") {
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i] as FallbackToken;
      const prev = tokens[i - 1];
      if (tok.kind === "word" && (tok.text === "new" || tok.text === "function" || tok.text === "class")) return true;
      if (tok.kind !== "punct") continue;
      if (tok.text === "=>" || tok.text === "{") return true;
      if (tok.text === "(" && canBeCalleeEnd(prev)) return true;
      if (tok.text === "[" && !canBeCalleeEnd(prev)) return true;
    }
    return false;
  }
  if ((tokens[0] as FallbackToken | undefined)?.kind !== "word") return true;
  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i] as FallbackToken;
    if (isPunct(tok, ".") && tokens[i + 1]?.kind === "word") {
      i += 2;
    } else if (isPunct(tok, "[") && tokens[i + 1]?.kind !== "punct" && isPunct(tokens[i + 2], "]")) {
      i += 3;
    } else {
      return true;
    }
  }
  return false;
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

/** Canonical key of a single-line operand slice and whether it can make a fresh value; null when empty, bare literal, or refused. */
function canonicalFallbackKey(raw: string, language: Language): CanonicalOperand | null {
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
  return { key: out, fresh: holdsFreshTokens(stripped, language) };
}

/**
 * Scans one balanced single-line operand starting at `from` up to a top-level delimiter in `stops` (or, when
 * `stopAtPyOp` is true, up to top-level `==` or word `is`). Tracks nested `()`, `[]`, `{}`, quotes, and JS block
 * comments. Linear in the characters it passes; the slice is canonicalized later (`sameOperands`).
 */
function scanOperand(
  text: string,
  from: number,
  language: Language,
  stops: ReadonlySet<string>,
  stopAtPyOp = false,
): OperandSpan {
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
      if (close === -1) return NO_OPERAND(text.length);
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
    if (c === "`") return NO_OPERAND(i + 1);
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) {
        if (stops.has(c)) break;
        return NO_OPERAND(i);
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
  if (quote !== "" || depth !== 0) return NO_OPERAND(i);
  const raw = text.slice(start, i).trim();
  return raw === "" ? NO_OPERAND(i) : { end: i, raw };
}

const STOP_CLOSE = new Set([")"]);
const STOP_COMMA_OR_CLOSE = new Set([",", ")"]);
const STOP_COMMA = new Set([","]);
const STOP_PY_END = new Set([",", "#"]);

/** Whether the `expect(E1).toBe(E2)` read whose `(` ends at `from`, the index just after the opener, is a hit. */
function jsAttempt(text: string, from: number): boolean {
  const first = scanOperand(text, from, "jsts", STOP_CLOSE);
  if (first.raw === null) return false;
  let k = skipBlanks(text, first.end);
  if (text.charAt(k) !== ")") return false;
  k++;
  const matcher = JS_MATCHERS.find((m) => text.startsWith(m, k));
  if (matcher === undefined) return false;
  const second = scanOperand(text, k + matcher.length, "jsts", STOP_CLOSE);
  if (second.raw === null) return false;
  k = skipBlanks(text, second.end);
  if (text.charAt(k) !== ")") return false;
  return sameOperands(first.raw, second.raw, "jsts", JS_IDENTITY_MATCHERS.has(matcher));
}

/**
 * The attempt for one two-argument call `opener(E1, E2` whose `(` ends at `from`, in one language. For an identity
 * opener (`identity`), an operand that can make a fresh value is not read.
 */
function pairAttempt(language: Language, identity: boolean): (text: string, from: number) => boolean {
  return (text, from) => {
    const first = scanOperand(text, from, language, STOP_COMMA);
    if (first.raw === null) return false;
    let k = skipBlanks(text, first.end);
    if (text.charAt(k) !== ",") return false;
    const second = scanOperand(text, k + 1, language, STOP_COMMA_OR_CLOSE);
    if (second.raw === null) return false;
    k = skipBlanks(text, second.end);
    const after = text.charAt(k);
    if (after !== ")" && after !== ",") return false;
    return sameOperands(first.raw, second.raw, language, identity);
  };
}

const jsIdentityPairAttempt = pairAttempt("jsts", true);
const jsValuePairAttempt = pairAttempt("jsts", false);
const pythonValuePairAttempt = pairAttempt("python", false);
const pythonIdentityPairAttempt = pairAttempt("python", true);

/**
 * Characters that may not stand in a quoted key the diff-only reader skips (`insideQuotedKey`): each is what a line
 * needs to turn a quote that looks like code into text, or text into code (a template's backtick, `${`, `{` of JSX
 * text, a regular expression's or a comment's `/` and `*`, an escape, the other quote, a Python comment).
 */
const KEY_FORBIDDEN = new Set(["`", "/", "*", "\\", "{", "}", "$", "#", "'", '"']);

/** The quote characters of JS/TS and Python. */
const QUOTES = new Set(["`", "'", '"']);

/**
 * Whether index `i` of a line read from the diff alone lies inside a quoted subscript key, `x["..."]` or `x['...']`
 * (after a word character, `)` or `]`), whose opening quote is the first quote of the line and whose text holds none of
 * `KEY_FORBIDDEN` (CORE-623: an opener inside a string key is not read). The rule needs no string state: a line that starts inside a template, a block comment, a regular
 * expression or JSX text can only turn such a key into code through one of the forbidden characters. A line that starts
 * inside a string continued with a backslash on an unchanged line above is the one case it cannot see
 * (docs/LIMITS.md).
 */
function insideQuotedKey(text: string, i: number): boolean {
  let open = i - 1;
  while (open >= 0 && text.charAt(open) !== '"' && text.charAt(open) !== "'") open--;
  if (open < 2 || text.charAt(open - 1) !== "[") return false;
  // The key's quote must be the first quote of the line: otherwise it may close an earlier string and the next quote
  // open another, with code between them (`s = "k x["; expect(a).toBe(a); t = "]"`).
  for (let k = 0; k < open; k++) if (QUOTES.has(text.charAt(k))) return false;
  const before = text.charAt(open - 2);
  if (!isWordChar(before) && before !== ")" && before !== "]") return false;
  const quote = text.charAt(open);
  const close = text.indexOf(quote, i);
  if (close === -1 || text.charAt(close + 1) !== "]") return false;
  for (let k = open + 1; k < close; k++) if (KEY_FORBIDDEN.has(text.charAt(k))) return false;
  return true;
}

/**
 * Scans a line for every opener (nested ones included) outside text; true at the first read that is a
 * self-comparison. With `spans` (an exact reading of the head file, `stringSpans.ts`), text is the line's string spans.
 * Without (`undefined`, the diff alone), no quote is guessed at, so an opener in a string is read too (a false
 * positive, never a hidden assertion), save one inside a quoted subscript key (`insideQuotedKey`).
 */
function openerHit(
  text: string,
  opener: string,
  attempt: (text: string, from: number) => boolean,
  spans: readonly StringSpan[] | undefined,
  exact: boolean,
): boolean {
  const length = opener.length;
  let i = text.indexOf(opener);
  while (i !== -1) {
    const spanEnd = exact ? stringSpanEndAt(spans, i) : -1;
    if (spanEnd !== -1) {
      i = text.indexOf(opener, spanEnd);
      continue;
    }
    if (
      (i === 0 || !isWordChar(text.charAt(i - 1))) &&
      (exact || !insideQuotedKey(text, i)) &&
      attempt(text, i + length)
    ) {
      return true;
    }
    i = text.indexOf(opener, i + 1);
  }
  return false;
}

/** `assert E1 == E2` or `assert E1 is E2` opening the line outside string spans. */
function pythonAssertHit(text: string, spans: readonly StringSpan[] | undefined): boolean {
  const at = skipBlanks(text, 0);
  if (stringSpanEndAt(spans, at) !== -1) return false;
  const wordAt = at + ASSERT_WORD.length;
  if (!text.startsWith(ASSERT_WORD, at) || !isBlank(text.charAt(wordAt))) return false;
  const first = scanOperand(text, wordAt, "python", STOP_PY_END, true);
  if (first.raw === null) return false;
  const k = skipBlanks(text, first.end);
  let operandsAt: number;
  let identity = false;
  if (text.startsWith("==", k)) {
    if (text.charAt(k + 2) === "=") return false;
    operandsAt = k + 2;
  } else if (text.startsWith("is", k) && isBlank(text.charAt(k + 2))) {
    const next = skipBlanks(text, k + 2);
    if (text.slice(next, wordEnd(text, next)) === "not") return false;
    operandsAt = k + 2;
    identity = true;
  } else {
    return false;
  }
  const second = scanOperand(text, operandsAt, "python", STOP_PY_END);
  if (second.raw === null) return false;
  const end = skipBlanks(text, second.end);
  const after = text.charAt(end);
  if (end < text.length && after !== "," && after !== "#") return false;
  return sameOperands(first.raw, second.raw, "python", identity);
}

function isSelfComparison(
  entry: DiffLineText,
  language: Language,
  spans: readonly StringSpan[] | undefined,
  exact: boolean,
): boolean {
  const text = entry.text.length > MAX_LINE ? entry.text.slice(0, MAX_LINE) : entry.text;
  if (language === "jsts") {
    return (
      openerHit(text, EXPECT_OPEN, jsAttempt, spans, exact) ||
      JS_ASSERT_IDENTITY_OPENS.some((opener) => openerHit(text, opener, jsIdentityPairAttempt, spans, exact)) ||
      JS_ASSERT_VALUE_OPENS.some((opener) => openerHit(text, opener, jsValuePairAttempt, spans, exact))
    );
  }
  return (
    pythonAssertHit(text, spans) ||
    openerHit(text, ASSERT_EQUAL_OPEN, pythonValuePairAttempt, spans, exact) ||
    openerHit(text, ASSERT_IS_OPEN, pythonIdentityPairAttempt, spans, exact) ||
    openerHit(text, ASSERT_EQUALS_OPEN, pythonValuePairAttempt, spans, exact)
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
export function selfComparisonLines(file: DiffFile, language: Language, spans?: LineStringSpans): number[] {
  const candidates: DiffLineText[] = [];
  for (const hunk of file.hunks ?? []) {
    for (const entry of hunk.added) {
      if (isSelfComparison(entry, language, spans?.get(entry.line), spans !== undefined)) candidates.push(entry);
    }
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
