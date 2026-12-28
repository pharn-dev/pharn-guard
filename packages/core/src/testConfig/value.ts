import { byCodeUnit, cutCodeUnits, isUnsafeCode } from "../text.js";

/** Values nested deeper than this are read as opaque. */
export const MAX_CONFIG_VALUE_DEPTH = 64;
/**
 * The deepest nesting of a JS or TS config TI09 reads; a deeper one is refused as `too-deep`. The parser recurses, and
 * where its stack ends (from about 450 levels) differs from run to run, so the bound sits well below that: the same
 * config gets the same answer every time. The parts of a `+` or of a chain of calls are one level: the parser reads them
 * in a loop.
 */
export const MAX_CONFIG_TREE_DEPTH = 200;

/** The longest config text (in UTF-16 code units) TI09 reads; longer text is refused as `too-large`. */
export const MAX_CONFIG_CHARS = 524_288;
/**
 * The most a JS or TS config may read as once its `const` names are followed, in UTF-16 code units of the values and keys
 * read, each counted as often as it is used: four times the longest text. Eight names deep, a few hundred bytes can
 * otherwise stand for billions of values. A config past it is refused as `too-large`.
 */
export const MAX_CONFIG_EXPANDED_CHARS = 4 * MAX_CONFIG_CHARS;
/** The most top-level `const` names followed from one identifier. */
export const MAX_CONFIG_IDENT_HOPS = 8;
/** The longest value text a finding carries, in UTF-16 code units, the cut mark included. */
export const MAX_VALUE_CHARS = 80;
/** The longest key text a finding carries, in UTF-16 code units, the cut mark included. */
export const MAX_KEY_CHARS = 100;

/** One property of an object value: its value and the 1-based line of its name in that side's text (null when unknown). */
export interface ConfigEntry {
  value: ConfigValue;
  line: number | null;
}

/**
 * A config value as TI09 reads it. `opaque` is anything that is not a literal: its text is the normalized source. An
 * `open` object may hold keys the reader could not see (a spread, a shorthand property, a computed key, a method, or a
 * `mergeConfig` result); `extras` holds the normalized texts of those.
 */
export type ConfigValue =
  | { type: "string"; value: string }
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "null" }
  | { type: "array"; items: ConfigValue[] }
  | { type: "object"; entries: Map<string, ConfigEntry>; open: boolean; extras: string[] }
  | { type: "opaque"; text: string };

/**
 * What a reader gives for one config text: the root value (null when the text holds no section or table to read), or
 * the reason the text was refused: `too-large`, `too-deep`, `syntax-error`, `invalid-json`, `invalid-yaml`,
 * `invalid-ini` or `invalid-toml`.
 */
export type ReadResult = { ok: true; root: ConfigValue | null } | { ok: false; reason: string };

/** The result of looking a key path up in a value. */
export type Lookup = { found: ConfigEntry } | "unset" | "unknown";

/**
 * Looks `path` up from `root`. `unset` means the key is not there: absent from a closed object, or below an unset or
 * non-object parent. `unknown` means it may be there: absent from an open object, or below an opaque parent.
 */
export function lookup(root: ConfigValue, path: readonly string[]): Lookup {
  let current: ConfigValue = root;
  let entry: ConfigEntry | null = null;
  for (const segment of path) {
    if (current.type === "opaque") return "unknown";
    if (current.type !== "object") return "unset";
    const next: ConfigEntry | undefined = current.entries.get(segment);
    if (next === undefined) return current.open ? "unknown" : "unset";
    entry = next;
    current = next.value;
  }
  return entry === null ? "unset" : { found: entry };
}

/** Replaces each control, invisible or bidirectional character (see text.ts) and each lone surrogate with U+FFFD. */
function replaceUnsafe(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text.slice(i, i + 2);
        i++;
      } else {
        out += "�";
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      out += "�";
    } else if (isUnsafeCode(unit)) {
      out += "�";
    } else {
      out += text[i];
    }
  }
  return out;
}

/**
 * `text` made safe and cut to `max` units, reading no more of it than the cut keeps. Two units past the limit are enough: the
 * text is still too long, and a surrogate pair at the cut is still whole.
 */
function cutSafe(text: string, max: number): string {
  return cutCodeUnits(replaceUnsafe(text.length > max + 2 ? text.slice(0, max + 2) : text), max);
}

/** A value text for a finding: control characters and lone surrogates become U+FFFD, then cut to 80 units, `…` in. */
export function cutValue(text: string): string {
  return cutSafe(text, MAX_VALUE_CHARS);
}

/** A detail sentence of at most the 300 code units the report allows, `…` included when it is cut. */
export function cutDetail(text: string): string {
  return cutSafe(text, 300);
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const DIGITS = /^\d+$/;

/**
 * The dotted key text of a path. A segment that is not an identifier or all digits is written `["…"]` with JSON quoting.
 * Control characters are replaced and the whole is cut to 100 code units, `…` included. Many paths that share long
 * segments are written with one `known` map, which keeps what each segment is written as.
 */
export function keyText(segments: readonly string[], known: Map<string, string> = new Map()): string {
  let out = "";
  for (const segment of segments) {
    let text = known.get(segment);
    if (text === undefined) {
      // No more than the cut can keep: what follows it is never shown.
      const start = segment.slice(0, MAX_KEY_CHARS + 2);
      text = IDENTIFIER.test(segment) || DIGITS.test(segment) ? `.${start}` : `[${JSON.stringify(start)}]`;
      known.set(segment, text);
    }
    out += out === "" && text.startsWith(".") ? text.slice(1) : text;
    if (out.length > MAX_KEY_CHARS + 2) break;
  }
  return cutSafe(out, MAX_KEY_CHARS);
}

const isIdentChar = (ch: string | undefined): boolean =>
  ch !== undefined && (/[\w$]/.test(ch) || ch.charCodeAt(0) > 127);

/**
 * The source text of an expression with `//` and block comments dropped outside string and template literals and
 * whitespace deleted, except one space kept between two identifier characters. Written by hand, so two spellings of
 * the same expression that differ in layout only print the same.
 */
export function normalizeOpaque(source: string): string {
  let out = "";
  /** The last character of `out`, kept apart: reading it from a text still being built copies the whole text. */
  let last: string | undefined;
  let pendingSpace = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i] as string;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close === -1 ? source.length : close + 2;
      pendingSpace = pendingSpace || last !== undefined;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== ch) j += source[j] === "\\" ? 2 : 1;
      pendingSpace = false;
      out += source.slice(i, Math.min(j + 1, source.length));
      last = source[Math.min(j, source.length - 1)];
      i = j + 1;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = last !== undefined;
      i++;
      continue;
    }
    if (pendingSpace && isIdentChar(last) && isIdentChar(ch)) out += " ";
    pendingSpace = false;
    out += ch;
    last = ch;
    i++;
  }
  return out;
}

/**
 * The compact text of a value, stable under reformatting: static values as JSON with object keys sorted, opaque values
 * as their normalized text. Two values are equal when their printed texts are equal.
 */
export function printValue(value: ConfigValue): string {
  switch (value.type) {
    case "string":
    case "number":
    case "boolean":
      return JSON.stringify(value.value);
    case "null":
      return "null";
    case "opaque":
      return value.text;
    case "array":
      return `[${value.items.map(printValue).join(",")}]`;
    case "object": {
      const keys = [...value.entries.keys()].sort(byCodeUnit);
      const parts = keys.map(
        (key) => `${JSON.stringify(key)}:${printValue((value.entries.get(key) as ConfigEntry).value)}`,
      );
      for (const extra of [...value.extras].sort()) parts.push(`...${extra}`);
      return `{${parts.join(",")}}`;
    }
  }
}

/** A closed object with no keys. */
export function emptyObject(open = false): ConfigValue {
  return { type: "object", entries: new Map(), open, extras: [] };
}

/** Whether a value is a literal: it holds no opaque part. */
export function isStatic(value: ConfigValue): boolean {
  switch (value.type) {
    case "opaque":
      return false;
    case "array":
      return value.items.every(isStatic);
    case "object":
      return !value.open && [...value.entries.values()].every((entry) => isStatic(entry.value));
    default:
      return true;
  }
}
