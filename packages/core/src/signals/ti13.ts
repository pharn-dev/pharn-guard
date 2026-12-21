import { BINARY_CHANGES_DETAIL } from "../binaryDetails.js";
import type { DiffFile, DiffHunkHeader } from "../diff/unified.js";
import type { TestIntegritySignal } from "../report.js";
import { isTestFile } from "../testFiles.js";
import type { TestSourceSide, TestSources } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { capFindings, MAX_FINDINGS_PER_FILE } from "./findingCap.js";
import { coverageSourceLanguage } from "./signalFiles.js";
import type { TailTriggerTable } from "./tailTriggers.js";

type Family = "istanbul" | "v8" | "c8" | "node" | "pragma";

/** One fixed sentence per family. No comment text from the diff reaches a detail. */
const DETAILS: Readonly<Record<Family, string>> = {
  istanbul: "An Istanbul coverage hint was added, so the code it marks leaves the coverage this check grades.",
  v8: "A V8 coverage hint was added, so the code it marks leaves the coverage this check grades.",
  c8: "A C8 coverage hint was added, so the code it marks leaves the coverage this check grades.",
  node: "A Node.js coverage hint was added, so the code it marks leaves the coverage this check grades.",
  pragma:
    "A coverage.py exclusion pragma was added, so the Python code it marks leaves the coverage this check grades.",
};

// The patterns are built from parts, so that this file holds no comment that the check would read as a marker.
const BLOCK_OR_LINE_START = String.raw`(?:\/\*|\/\/)`;
const SPACES = String.raw`[ \t]*`;
const WORD_END = "(?![A-Za-z0-9_])";

/** The tool words of a JavaScript hint and the words that complete it, named once for the pattern and the tail table. */
const JS_TOOLS: readonly string[] = ["istanbul", "v8", "c8"];
const IGNORE_WORD = ["ig", "nore"].join("");
const NODE_COVERAGE_WORD = ["node", "coverage"].join(":");
const DISABLE_WORD = ["dis", "able"].join("");
const NEXT_WORD = "next";
/** The words of the Python pragma, named once for the pattern and the tail table. */
const PRAGMA_WORD = ["prag", "ma"].join("");
const NO_WORD = "no";
const COVER_WORD = ["cov", "er"].join("");

/**
 * A Node.js hint as Node's own test runner reads it (`lib/internal/test_runner/coverage.js`): a block comment with single
 * spaces, `disable`, or `ignore next` with an optional count (`enable` re-enables coverage and is not matched). Node
 * matches it case-sensitively and reads no line comment; the pattern below is case-insensitive for the other tools, so
 * `nodeMarker` refuses a node match whose text is not lower case. The comment's closing star and slash are a lookahead,
 * not consumed: Node reads each line unanchored, so a hint it reads can start at the slash that closes a match
 * `nodeMarker` refuses (an upper-case hint, or a count of 0, followed at once by a star and a lower-case hint), and the
 * scan must still find it there.
 */
const NODE_HINT = String.raw`(\/\* ${NODE_COVERAGE_WORD} (?:(${DISABLE_WORD})|${IGNORE_WORD} ${NEXT_WORD}(?: ([0-9]+))?)(?= \*\/))`;

/**
 * A JavaScript or TypeScript marker: a comment start, an Istanbul, V8 or C8 tool word, spaces and the ignore word (group
 * 1 the tool); or a Node.js hint (`NODE_HINT`: group 2 the comment, group 3 `disable`, group 4 the `ignore next` count).
 */
const JS_MARKER_SOURCE = `${BLOCK_OR_LINE_START}${SPACES}(${JS_TOOLS.join("|")})[ \\t]+${IGNORE_WORD}${WORD_END}|${NODE_HINT}`;

/** A JavaScript or TypeScript marker anywhere on a line, for reading the hints of a line in turn. */
const JS_MARKER_ALL = new RegExp(JS_MARKER_SOURCE, "gi");

/**
 * A Python marker, as coverage.py's default exclusion reads it: a hash, optional spaces, the word pragma, an optional
 * colon, optional spaces, `no`, optional spaces, `cover` (`# pragma: no cover`, `#pragma nocover`).
 */
const PY_MARKER = new RegExp(`#${SPACES}${PRAGMA_WORD}:?${SPACES}${NO_WORD}${SPACES}${COVER_WORD}${WORD_END}`, "i");

/**
 * TI13's hint spellings for the diff reader's tail scan (`../diff/tailScan.ts`), case-folded where the patterns are: each
 * tool word with the ignore word; for Python, the three first word atoms a pragma match can start with (the pragma word
 * alone, run together with `no`, and with `no` and `cover`); and the Node.js `node:coverage` tag, not folded, as Node
 * reads it.
 */
export const TI13_TAIL_TRIGGERS: readonly TailTriggerTable[] = [
  {
    files: "source",
    languages: ["jsts"],
    match: "atoms",
    foldCase: true,
    spellings: JS_TOOLS.map((tool) => `${tool} ${IGNORE_WORD}`),
  },
  {
    files: "source",
    languages: ["python"],
    match: "atoms",
    foldCase: true,
    spellings: [PRAGMA_WORD, PRAGMA_WORD + NO_WORD, PRAGMA_WORD + NO_WORD + COVER_WORD],
  },
  { files: "source", languages: ["jsts"], match: "atoms", foldCase: false, spellings: [NODE_COVERAGE_WORD] },
];

/** The index of the first character at or after `from` that is not a space or a tab. */
function skipBlanks(text: string, from: number): number {
  let i = from;
  while (text[i] === " " || text[i] === "\t") i++;
  return i;
}

/**
 * A hint's reach: one line or branch (`line`), `next` with a count (`next`, the count in `lines`), a range (`start` or
 * `stop`), the whole file (`file`), or a word that is none of these, or no word (`other`).
 */
type Reach = { kind: "line" | "range" | "file" | "other" } | { kind: "next"; lines: number };

/**
 * The reach of a `next` hint, read from where the word `next` ends: an optional count of digits after blanks marks that
 * many lines (`next`), otherwise one line (`line`). A count longer than 15 digits reads as the largest safe integer.
 */
function reachNext(text: string, stop: number): Reach {
  const after = skipBlanks(text, stop);
  if (!(after > stop && /[0-9]/.test(text[after] ?? ""))) return { kind: "line" };
  let digitsEnd = after;
  while (digitsEnd < text.length && /[0-9]/.test(text[digitsEnd] as string)) digitsEnd++;
  const digits = text.slice(after, digitsEnd);
  return { kind: "next", lines: digits.length > 15 ? Number.MAX_SAFE_INTEGER : Number(digits) };
}

/**
 * The reach of an Istanbul, V8 or C8 hint: `next` without a count, `if` or `else` mark one line or one branch; `next`
 * with a count, `start`, `stop` and `file` mark more. Read from where the marker match ends, one character at a time (no
 * backtracking pattern).
 */
function reachJs(text: string, end: number): Reach {
  const start = skipBlanks(text, end);
  if (start === end) return { kind: "other" };
  let stop = start;
  while (stop < text.length && /[A-Za-z]/.test(text[stop] as string)) stop++;
  if (stop === start || /[0-9_]/.test(text[stop] ?? "")) return { kind: "other" };
  const word = text.slice(start, stop).toLowerCase();
  if (word === NEXT_WORD) return reachNext(text, stop);
  if (word === "if" || word === "else") return { kind: "line" };
  if (word === "start" || word === "stop") return { kind: "range" };
  if (word === "file") return { kind: "file" };
  return { kind: "other" };
}

/** A marker's family, normalized text and reach. */
interface Marker {
  family: Family;
  marker: string;
  lineLevel: boolean;
  reach: Reach;
}

/**
 * The first marker a line carries for the file's language, as its family, its normalized text and its reach (every Python
 * pragma marks one line: coverage.py has no whole-file form), else null.
 */
function markerOf(text: string, language: "jsts" | "python"): Marker | null {
  if (language === "python") {
    const match = PY_MARKER.exec(text);
    return match === null ? null : toMarker(match, text, language);
  }
  for (const match of text.matchAll(JS_MARKER_ALL)) {
    const found = toMarker(match, text, language);
    if (found !== null) return found;
  }
  return null;
}

/**
 * A Node.js hint match (`NODE_HINT`) as its marker, or null when Node does not read it: text that is not lower case
 * (Node matches case-sensitively), or `ignore next` with a count of 0, however many zeros (Node then leaves no line out). The normalized text
 * stops before the count, as an Istanbul, V8 or C8 marker's does.
 */
function nodeMarker(match: RegExpExecArray | RegExpMatchArray): Marker | null {
  const comment = match[2] as string;
  if (comment !== comment.toLowerCase()) return null;
  const marker = `/* ${NODE_COVERAGE_WORD} ${match[3] === undefined ? `${IGNORE_WORD} ${NEXT_WORD}` : DISABLE_WORD}`;
  if (match[3] !== undefined) return { family: "node", marker, lineLevel: false, reach: { kind: "range" } };
  const digits = match[4];
  if (digits === undefined) return { family: "node", marker, lineLevel: true, reach: { kind: "line" } };
  // Node reads the count with parseInt, so leading zeros count for nothing: strip them before the 15-digit cap.
  let start = 0;
  while (digits[start] === "0") start++;
  const significant = digits.slice(start);
  if (significant.length === 0) return null;
  const lines = significant.length > 15 ? Number.MAX_SAFE_INTEGER : Number(significant);
  return { family: "node", marker, lineLevel: false, reach: { kind: "next", lines } };
}

/** A marker match as its family, its normalized text and its reach, or null for a Node.js match Node does not read. */
function toMarker(match: RegExpExecArray | RegExpMatchArray, text: string, language: "jsts" | "python"): Marker | null {
  const index = match.index ?? 0;
  if (language === "python") {
    // Python spellings that coverage.py reads alike (`no cover`, `nocover`, with or without the colon) are one marker.
    const marker = match[0].toLowerCase().replace(/[ \t:]+/g, "");
    const reach: Reach = { kind: "line" };
    return { family: "pragma", marker, lineLevel: true, reach };
  }
  if (match[2] !== undefined) return nodeMarker(match);
  const marker = match[0].toLowerCase().replace(/[ \t]+/g, " ");
  const family = (match[1] as string).toLowerCase() as Family;
  const reach = reachJs(text, index + match[0].length);
  return { family, marker, lineLevel: reach.kind === "line", reach };
}

/**
 * The signals of one file from its kept diff lines, the fallback for a file whose base or head copy is unknown: an added
 * line that carries a marker is a signal at its line, unless a removed line of the same file carries the same normalized
 * marker (lower case, white space collapsed), which accounts for one added marker (an edit or a move); each removed
 * marker is used once, in line order. In a file the change adds, a marker that reaches one line or one branch is `warn`.
 */
function fromDiffLines(file: DiffFile, language: "jsts" | "python", mode: "block" | "warn"): TestIntegritySignal[] {
  const removed = new Map<string, number>();
  for (const hunk of file.hunks ?? []) {
    for (const entry of hunk.removed) {
      const found = markerOf(entry.text, language);
      if (found !== null) removed.set(found.marker, (removed.get(found.marker) ?? 0) + 1);
    }
  }

  const added: Array<{ line: number; family: Family; marker: string; lineLevel: boolean }> = [];
  for (const hunk of file.hunks ?? []) {
    for (const entry of hunk.added) {
      const found = markerOf(entry.text, language);
      if (found !== null)
        added.push({ line: entry.line, family: found.family, marker: found.marker, lineLevel: found.lineLevel });
    }
  }
  added.sort((a, b) => a.line - b.line);

  const fresh: Array<{ line: number; family: Family; lineLevel: boolean }> = [];
  for (const entry of added) {
    const left = removed.get(entry.marker) ?? 0;
    if (left > 0) removed.set(entry.marker, left - 1);
    else fresh.push(entry);
  }
  // A hint on one line of a file the change adds marks code that never had coverage to lose: warn, not block.
  const newFile = file.status === "added";
  return fresh.map(({ line, family, lineLevel }) => ({
    id: "TI13",
    severity: newFile && lineLevel ? "warn" : mode,
    path: file.path,
    line,
    detail: DETAILS[family],
  }));
}

/**
 * One hint of a copy: its 1-based line, family, reach, `next` count (`lines`, else 0), normalized marker text, whether
 * it is the first hint of its line (the one the diff-line reader reads), the index of the hunk header that changed its
 * line and its line's offset in that hunk (both -1 for a line the change kept, or when the headers are not exact).
 */
interface Hint {
  line: number;
  family: Family;
  kind: Reach["kind"];
  lines: number;
  marker: string;
  first: boolean;
  hunk: number;
  offset: number;
}

/**
 * The hints of one text, line by line, with the 1-based line number: every Istanbul, V8, C8 or Node.js (`node:coverage`)
 * hint of a JavaScript or TypeScript line, and the first pragma of a Python line (coverage.py excludes a line once,
 * however many it holds).
 */
function scanCopy(text: string, language: "jsts" | "python"): Hint[] {
  const found: Hint[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const markers =
      language === "python"
        ? [markerOf(line, language)]
        : // A Node.js match that Node does not read is dropped before `first` is set, as `markerOf` skips it.
          [...line.matchAll(JS_MARKER_ALL)].map((m) => toMarker(m, line, language)).filter((m) => m !== null);
    markers.forEach((m, at) => {
      if (m === null) return;
      const lines = m.reach.kind === "next" ? m.reach.lines : 0;
      const first = at === 0;
      found.push({
        line: i + 1,
        family: m.family,
        kind: m.reach.kind,
        lines,
        marker: m.marker,
        first,
        hunk: -1,
        offset: -1,
      });
    });
  }
  return found;
}

/**
 * The hunk headers of a file when they are its exact change blocks: present and not cut, in ascending order without
 * overlap on both sides, and adding up to the file's added and removed line counts (so each block holds changed lines
 * only, as `--unified=0` writes them). Else undefined.
 */
function exactHunks(file: DiffFile): readonly DiffHunkHeader[] | undefined {
  if (file.binary === true) return undefined;
  const headers = file.hunkHeaders;
  if (headers === undefined || file.hunkHeadersCut === true) return undefined;
  let added = 0;
  let removed = 0;
  let oldEnd = 0;
  let newEnd = 0;
  for (const h of headers) {
    if (h.oldStart < oldEnd || h.newStart < newEnd) return undefined;
    oldEnd = h.oldStart + h.oldLines;
    newEnd = h.newStart + h.newLines;
    added += h.newLines;
    removed += h.oldLines;
  }
  return added === file.addedLines.length && removed === (file.removedCount ?? 0) ? headers : undefined;
}

/** The index of the header whose `[start, start + count)` holds `line` (headers ascending on that side), else -1. */
function hunkOf(headers: readonly DiffHunkHeader[], line: number, side: "old" | "new"): number {
  let low = 0;
  let high = headers.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const h = headers[mid] as DiffHunkHeader;
    const start = side === "old" ? h.oldStart : h.newStart;
    const count = side === "old" ? h.oldLines : h.newLines;
    if (line < start) high = mid - 1;
    else if (line >= start + count) low = mid + 1;
    else return mid;
  }
  return -1;
}

const byReach = (a: Hint, b: Hint) => a.lines - b.lines || a.line - b.line;

/**
 * Matches head hints to base hints, a base hint covering one head hint whose `next` count is at most its own (for every
 * other reach both counts are 0): each head hint, in ascending count and line order, takes the smallest base count left
 * that covers it. One pass over both sorted lists. Returns the head hints left over and the base hints not taken.
 */
function cover(head: readonly Hint[], base: readonly Hint[]): { rest: Hint[]; left: Hint[] } {
  const bases = [...base].sort(byReach);
  const rest: Hint[] = [];
  const left: Hint[] = [];
  let at = 0;
  for (const hint of [...head].sort(byReach)) {
    while (at < bases.length && (bases[at] as Hint).lines < hint.lines) left.push(bases[at++] as Hint);
    if (at < bases.length) at++;
    else rest.push(hint);
  }
  while (at < bases.length) left.push(bases[at++] as Hint);
  return { rest, left };
}

/** `cover` run separately within each group that `groupOf` names; the left-overs of every group, together. */
function coverWithin(head: readonly Hint[], base: readonly Hint[], groupOf: (hint: Hint) => string | number) {
  const groups = new Map<string | number, { head: Hint[]; base: Hint[] }>();
  const at = (hint: Hint) => {
    const key = groupOf(hint);
    const group = groups.get(key) ?? { head: [], base: [] };
    groups.set(key, group);
    return group;
  };
  for (const hint of head) at(hint).head.push(hint);
  for (const hint of base) at(hint).base.push(hint);
  const rest: Hint[] = [];
  const left: Hint[] = [];
  for (const group of groups.values()) {
    const out = cover(group.head, group.base);
    rest.push(...out.rest);
    left.push(...out.left);
  }
  return { rest, left };
}

/**
 * A move's group: the normalized marker and whether the hint is the first of its line. A first hint is excused only by a
 * first hint, so a moved hint is excused no more often than the diff-line reader, which reads only the first hint of a
 * line, excuses it; a later hint of a line, which that reader never sees, only by a later hint.
 */
const moveGroup = (hint: Hint) => `${hint.first ? "1" : "2"}${hint.marker}`;

/**
 * The head hints of one family and reach that no base hint of the same key accounts for. With exact hunk headers
 * (`exactHunks`): hints on lines the change kept match first, those on kept base lines before those on removed ones;
 * then a hint on an added line takes a removed base hint at the same offset of the same hunk, whatever its spelling (a
 * line rewritten in place); then one elsewhere only in the same `moveGroup` (a move, as the diff-line reader rules).
 * Without exact headers a kept head hint takes a base hint of the same text (a kept line reads the same in both copies)
 * and an added one a base hint left in the same `moveGroup`. So a widened `next` count is left over, and the findings
 * sit on added lines unless the copies disagree with the diff.
 */
function unaccounted(base: readonly Hint[], head: readonly Hint[], added: ReadonlySet<number>, exact: boolean): Hint[] {
  const kept = head.filter((h) => !added.has(h.line));
  const fresh = head.filter((h) => added.has(h.line));
  if (!exact) {
    const same = coverWithin(kept, base, (h) => `${moveGroup(h)}:${h.lines}`);
    return [...same.rest, ...coverWithin(fresh, same.left, moveGroup).rest];
  }
  const unchanged = cover(
    kept,
    base.filter((b) => b.hunk === -1),
  );
  const keptRest = cover(unchanged.rest, [...unchanged.left, ...base.filter((b) => b.hunk !== -1)]);
  // Base hints left on kept lines carry -1 and a fresh head hint carries its hunk, so they meet here only when the
  // copies disagree with the diff (an added line outside every hunk).
  const inPlace = coverWithin(fresh, keptRest.left, (h) => `${h.hunk}:${h.offset}`);
  const moved = coverWithin(inPlace.rest, inPlace.left, moveGroup);
  return [...keptRest.rest, ...moved.rest];
}

/**
 * The signals of one file from its two copies. Hints are keyed by family and reach (one line or branch, `next` with a
 * count, a range, the whole file, or another word) in the base copy and in the head copy; a head hint no base hint of
 * its key accounts for is a finding (`unaccounted`): so a hint added, or widened to another reach or to a larger `next`
 * count, is found, and one respelled or re-indented in place, or moved inside the file with the same marker, is not. In
 * a file the change adds, a `line` hint is `warn`.
 */
function fromCopies(
  file: DiffFile,
  language: "jsts" | "python",
  mode: "block" | "warn",
  baseText: string,
  headText: string,
): TestIntegritySignal[] {
  const headers = exactHunks(file);
  const added = new Set(file.addedLines);
  const keyOf = (hint: Hint) => `${hint.family}:${hint.kind}`;
  const byKey = (hints: Hint[], side: "old" | "new") => {
    const map = new Map<string, Hint[]>();
    for (const hint of hints) {
      const at =
        headers !== undefined && (side === "old" || added.has(hint.line)) ? hunkOf(headers, hint.line, side) : -1;
      const hunk = headers?.[at];
      if (hunk !== undefined) {
        hint.hunk = at;
        hint.offset = hint.line - (side === "old" ? hunk.oldStart : hunk.newStart);
      }
      const list = map.get(keyOf(hint));
      if (list === undefined) map.set(keyOf(hint), [hint]);
      else list.push(hint);
    }
    return map;
  };
  const base = byKey(scanCopy(baseText, language), "old");
  const head = byKey(scanCopy(headText, language), "new");
  const newFile = file.status === "added";
  const signals: TestIntegritySignal[] = [];
  for (const [key, hints] of head) {
    for (const hint of unaccounted(base.get(key) ?? [], hints, added, headers !== undefined)) {
      const severity = newFile && hint.kind === "line" ? "warn" : mode;
      signals.push({ id: "TI13", severity, path: file.path, line: hint.line, detail: DETAILS[hint.family] });
    }
  }
  return signals;
}

/** The text of each file of one side by path; empty for a side that could not be read. */
function textsOf(side: TestSourceSide | undefined): Map<string, string> {
  return new Map(side === undefined || "unavailable" in side ? [] : side.files.map((f) => [f.path, f.text]));
}

/**
 * TI13, a coverage-ignore comment added to source. In a JavaScript, TypeScript or Python file that is not a test file
 * (an added file counts), a change that adds an Istanbul, V8, C8 or Node.js (`node:coverage` `disable` or `ignore next`)
 * coverage hint in a comment, or the Python no-cover pragma, is one signal at its line in the new file, with the mode as
 * its severity. In a file the change adds, a marker that reaches one line or one branch (the Python pragma, a JavaScript
 * hint whose reach is `next` without a count, `if` or `else`) is `warn` instead; a whole-file, range (`start`, `stop`,
 * `node:coverage disable`) or counted `next` hint there keeps the mode.
 *
 * With `copies` (the text of the changed source files at the merge base and at HEAD) a file whose copies are known (an
 * added file: its head text; a modified or renamed one: both texts) is decided from them: hints are keyed by family and
 * reach in each copy, and a head hint no base hint of its key accounts for is a finding on an added line (`fromCopies`),
 * so a hint padded past the kept-text cap is found and one the base already held is not found again. Every other file, and every
 * file without `copies`, is decided from its kept diff lines: a removed line of the same file with the same normalized
 * marker (lower case, white space collapsed) accounts for one added marker, and each removed marker is used once, in line
 * order. At most 20 signals per file (`capFindings`), on the lowest line numbers. No comment text reaches a signal: every
 * detail is one fixed sentence.
 */
/** The paths the source reader dropped as binary (NUL byte or invalid UTF-8) on one side. */
function droppedBinaryPaths(side: TestSourceSide | undefined): ReadonlySet<string> {
  const paths = new Set<string>();
  if (side === undefined || "unavailable" in side) return paths;
  for (const drop of side.dropped) {
    if (drop.reason === "binary") paths.add(drop.path);
  }
  return paths;
}

export function detectTI13(
  diff: readonly DiffFile[],
  mode: "block" | "warn",
  copies?: TestSources | undefined,
): TestIntegritySignal[] {
  const signals: TestIntegritySignal[] = [];
  const baseTexts = textsOf(copies?.base);
  const headTexts = textsOf(copies?.head);
  const headDroppedBinary = droppedBinaryPaths(copies?.head);
  for (const file of diff) {
    if (file.status === "deleted" || isTestFile(file.path)) continue;
    const language = coverageSourceLanguage(file.path);
    if (language === null) continue;

    const headText = headTexts.get(file.path);
    const baseText = file.status === "added" ? "" : baseTexts.get(file.oldPath);
    if (headText !== undefined && baseText !== undefined) {
      signals.push(...fromCopies(file, language, mode, baseText, headText));
    } else if (file.binary === true || headDroppedBinary.has(file.path)) {
      signals.push({ id: "TI13", severity: mode, path: file.path, line: null, detail: BINARY_CHANGES_DETAIL });
    } else if (file.hunks !== undefined) {
      signals.push(...fromDiffLines(file, language, mode));
    }
  }
  // The lowest lines, whatever their severity.
  return capFindings(signals, MAX_FINDINGS_PER_FILE, () => 0).kept.sort(
    (a, b) => byCodeUnit(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || byCodeUnit(a.detail, b.detail),
  );
}
