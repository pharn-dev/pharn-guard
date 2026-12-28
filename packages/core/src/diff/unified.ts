import { cutCodeUnits } from "../text.js";
import { MAX_TAIL_SCAN_CHARS, type TailScanner, tailScanFor } from "./tailScan.js";

export type DiffFileStatus = "added" | "modified" | "renamed" | "deleted";

/** What the new side of a changed path is when it is not a regular file. */
export type DiffLinkMode = "symlink" | "submodule";

export interface DiffFile {
  /** Repo-relative path in the new tree (the old path for deleted files). */
  path: string;
  /** Path in the old tree; differs from `path` only for renames. */
  oldPath: string;
  status: DiffFileStatus;
  /** 1-based line numbers added in the new file, ascending. */
  addedLines: number[];
  /**
   * Set (to `true`) only when the diff shows the file as binary (`Binary files ... differ` or
   * `GIT binary patch`), so it carries no added lines. Absent on every other entry.
   */
  binary?: true;
  /**
   * Set only when the file's new side is not a file with text of its own, by the mode the diff prints: `symlink` (mode
   * `120000`, the added line is the link's target) or `submodule` (`160000`, the added line names a commit). A rename
   * without an edit prints no mode, so such an entry has no key. Absent on every other entry.
   */
  linkMode?: DiffLinkMode;
  /**
   * How many lines the diff removes from the file (the `-` lines of its hunks; every line of a deleted file). Present
   * only when it is at least 1, so an entry with no removed line has no such key. Org-policy rule P14 counts it.
   */
  removedCount?: number;
  /**
   * The four numbers of every hunk header of the file, in diff order, exactly as written (a missing count is 1), for
   * every file and every status, with no option and no text; empty when the diff shows no hunk for the file (a binary
   * file, a pure rename). At most `MAX_HUNK_HEADERS` are kept; a header with a number that is not a safe integer ends the
   * kept list with no mark. Absent only on an entry not built by the reader. It is not `newRanges`: that holds the new
   * side only, is opt-in through `keepRanges`, is never set on a deleted file and is bounded at 5000. It is not `hunks`
   * either, which is the kept text.
   */
  hunkHeaders?: DiffHunkHeader[];
  /** Set (to `true`) only on a file with more than `MAX_HUNK_HEADERS` hunk headers, so `hunkHeaders` holds the first of them. */
  hunkHeadersCut?: true;
  /**
   * The text of the added and removed lines, one entry per hunk. Present only when the caller selected this file with
   * the `keepText` option; then it is always an array, empty when the diff shows no hunk for the file (an empty file
   * deleted, a rename without edits). Absent when the text was not kept.
   */
  hunks?: DiffHunk[];
  /**
   * Set (to `true`) only on a file whose text was kept and ran past a bound (`MAX_KEPT_LINES`), so `hunks` holds the
   * start of it. Absent otherwise.
   */
  textTruncated?: true;
  /**
   * Set (to `true`) only on a file whose text was kept and one of whose kept added or removed lines was longer than
   * `MAX_KEPT_LINE_CHARS` with a character other than a space, a tab or a carriage return past that length, so `hunks`
   * holds that line without them. A line padded only with those three characters past the cap does not set it. It is
   * apart from `textTruncated`, which keeps its meaning (the 5000-line bound). Absent otherwise.
   */
  textLineCut?: true;
  /**
   * Set (to `true`) only on a file whose text was kept and one of whose kept ADDED lines was cut at
   * `MAX_KEPT_LINE_CHARS` with a character other than a space, a tab or a carriage return past that length. It is
   * `textLineCut` for the added side alone: a long line only on the removed side does not set it. Decided apart from
   * `textLineCut`, so a long removed line earlier in the file does not hide a long added line later in it. Absent
   * otherwise.
   */
  textAddedLineCut?: true;
  /**
   * Set (to `true`) only on a file with `textAddedLineCut` whose every kept added line that is longer than
   * `MAX_KEPT_LINE_CHARS` and has a character other than a space, a tab or a carriage return past that length, anywhere
   * up to its end, was read by the tail scan (`tailScan.ts`): none was longer than `MAX_TAIL_SCAN_CHARS` and none held a
   * spelling the file's line-reading signals react to. It is a clean verdict, so its absence is the safe side: a file
   * the reader did not scan (no scanner for its kind, an entry built by hand) has no such key, and the long-line rule
   * keeps marking it on `textAddedLineCut`. Absent otherwise.
   */
  textAddedTailClean?: true;
  /**
   * The word filter of the scanned lines (32 unsigned 32-bit numbers, a 1,024-bit filter of word hashes, never text),
   * present only on an entry with `textAddedTailClean` whose scanner keeps a filter (a JS/TS or Python test file) and
   * whose scanned lines held at least one word. The check asks it whether an alias name of the file may be among them
   * (`tailWordsHold`). Absent otherwise.
   */
  textAddedTailWords?: readonly number[];
  /**
   * The full text of every added line, in order, for the content scan (the prompt-injection signals PI01 to PI04).
   * Present only when the caller selected this file with the `keepAddedText` option; then it is always an array. It is
   * kept apart from `hunks`, which only the test-integrity signals read, and is bounded per file
   * (`MAX_ADDED_TEXT_LINES`) and per diff, by the budget the file counts against (`MAX_PRIORITY_ADDED_TEXT_CHARS` for
   * the files the `priorityAddedText` option selects, `MAX_OTHER_ADDED_TEXT_CHARS` for the rest).
   */
  addedText?: DiffLineText[];
  /**
   * Set (to `true`) only on a file whose added text was kept and ran past a bound (`MAX_ADDED_TEXT_LINES`, or the
   * diff-wide budget the file counts against), so `addedText` holds the start of it. Absent otherwise.
   */
  addedTextCut?: true;
  /**
   * The new-side range of every hunk header, as the header gives it (`+13,0` is `{ start: 13, count: 0 }`, `+7` is
   * `{ start: 7, count: 1 }`), so a line a hunk keeps as context can be told from one it adds. Present only when the
   * caller selected this file with the `keepRanges` option and the file is not deleted; then it is always an array,
   * empty when the diff shows no hunk for the file (a rename without edits). Absent otherwise.
   */
  newRanges?: DiffRange[];
  /**
   * Set (to `true`) only on a file with `newRanges` that ran past `MAX_KEPT_LINES` hunks, so `newRanges` holds the start
   * of them. Absent otherwise.
   */
  newRangesCut?: true;
}

/** The four numbers of one hunk header as it gives them (`@@ -a,b +c,d @@`); a missing count is 1. */
export interface DiffHunkHeader {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

/** Most hunk header positions kept for one file; the bound keeps the reader's memory bounded on a hostile diff. */
export const MAX_HUNK_HEADERS = 1000;

/** The new-side range of one hunk header: the first line and the number of lines, as written (a count of 0 is empty). */
export interface DiffRange {
  start: number;
  count: number;
}

/** One line of a hunk: its 1-based number (in the new file for added lines, the old file for removed lines) and its text. */
export interface DiffLineText {
  line: number;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  newStart: number;
  added: DiffLineText[];
  removed: DiffLineText[];
}

export interface UnifiedDiffOptions {
  /**
   * Which files keep the text of their added and removed lines, judged by their new and old path. Absent keeps no
   * text for any file, so memory holds the changed paths and added line numbers only.
   */
  keepText?: (file: { path: string; oldPath: string }) => boolean;
  /**
   * Which files keep the full text of their added lines in `addedText` (the content scan), judged by their new and old
   * path and by the mode of a link or a submodule (`linkMode`). Absent keeps no added text for any file.
   */
  keepAddedText?: (file: { path: string; oldPath: string; linkMode?: DiffLinkMode | undefined }) => boolean;
  /**
   * Which of the files `keepAddedText` selects count against the priority budget (`MAX_PRIORITY_ADDED_TEXT_CHARS`)
   * instead of the budget for every other file (`MAX_OTHER_ADDED_TEXT_CHARS`), judged by their new and old path. The
   * two budgets are apart, so other files cannot use up the priority one. Absent puts every file in the other budget.
   */
  priorityAddedText?: (file: { path: string; oldPath: string }) => boolean;
  /**
   * Which files keep the new-side range of each hunk header in `newRanges`, judged by their new and old path. Absent
   * keeps no range for any file, so the entries are exactly what they are without the option.
   */
  keepRanges?: (file: { path: string; oldPath: string }) => boolean;
}

/** Most lines (added plus removed) whose text is kept for one file, and the most hunks kept for it. */
export const MAX_KEPT_LINES = 5000;
/**
 * Most characters of one line that are kept. A cut that drops a character other than a space, a tab or a carriage
 * return marks the file `textLineCut`. An added line of a code file cut so is also read once by the tail scan
 * (`tailScan.ts`), up to `MAX_TAIL_SCAN_CHARS`, for the spellings the line-reading signals react to.
 */
export const MAX_KEPT_LINE_CHARS = 400;
/** Most added lines whose full text `addedText` keeps for one file. */
export const MAX_ADDED_TEXT_LINES = 50000;
/**
 * Most UTF-16 code units of added text one budget keeps across the whole diff; the line that crosses it is cut there.
 * There are two budgets of this size, `MAX_PRIORITY_ADDED_TEXT_CHARS` and `MAX_OTHER_ADDED_TEXT_CHARS`, so the reader
 * holds at most twice this much added text.
 */
export const MAX_ADDED_TEXT_CHARS = 8_000_000;
/** The budget of added text for the files `priorityAddedText` selects (the scan's agent instruction and Markdown files). */
export const MAX_PRIORITY_ADDED_TEXT_CHARS = MAX_ADDED_TEXT_CHARS;
/** The budget of added text for every other file `keepAddedText` selects. */
export const MAX_OTHER_ADDED_TEXT_CHARS = MAX_ADDED_TEXT_CHARS;

interface Entry {
  oldPath: string | null;
  newPath: string | null;
  status: DiffFileStatus;
  addedLines: number[];
  sawHunk: boolean;
  binary: boolean;
  linkMode: DiffLinkMode | undefined;
  removed: number;
  /** Decided at the first hunk (or at the end), once the paths are known; undefined until then. */
  keep: boolean | undefined;
  hunks: DiffHunk[];
  keptLines: number;
  truncated: boolean;
  /** A kept line lost a character other than a space, a tab or a carriage return to `MAX_KEPT_LINE_CHARS`. */
  lineCut: boolean;
  /** An ADDED kept line lost a character other than a space, a tab or a carriage return to `MAX_KEPT_LINE_CHARS`. */
  addedLineCut: boolean;
  /**
   * The verdict of the tail scan over the long added lines with ink past `MAX_KEPT_LINE_CHARS`: `unseen` (none yet),
   * `clean` (every one so far scanned, none over the bound, none with a token), or the final `marker` (a token, or a line
   * over the bound) or `unscanned` (no scanner for the file).
   */
  tail: "unseen" | "clean" | "marker" | "unscanned";
  /** The file's scanner, decided on first need by its new path; undefined until then, null when it has none. */
  scanner: TailScanner | null | undefined;
  /** Decided with `keep`, by `keepAddedText`; undefined until then. */
  keepAdded: boolean | undefined;
  /** Decided with `keepAdded`, by `priorityAddedText`: whether the file counts against the priority budget. */
  priority: boolean;
  addedText: DiffLineText[];
  addedCut: boolean;
  /** Decided with `keep`, by `keepRanges`; undefined until then. */
  keepRange: boolean | undefined;
  ranges: DiffRange[];
  rangesCut: boolean;
  /** The kept hunk header positions, at most `MAX_HUNK_HEADERS`. */
  headers: DiffHunkHeader[];
  /** Every hunk header seen for the entry, kept or not. */
  headerCount: number;
  /** A header with a number that is not a safe integer was seen: no later header is kept. */
  headersStopped: boolean;
  /** The entry has more than `MAX_HUNK_HEADERS` hunk headers. */
  headersCut: boolean;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse `git diff` unified output (any `--unified=N`, intended for N=0) into the
 * set of lines added per file. Only added lines in the new file count for
 * `addedLines`; the text of added and removed lines is kept only for the files
 * `options.keepText` selects. Handles new, deleted, renamed and binary files,
 * multiple hunks, and C-quoted paths.
 */
export function parseUnifiedDiff(text: string, options: UnifiedDiffOptions = {}): DiffFile[] {
  return parseUnifiedDiffLines(text.split(/\r?\n/), options);
}

/** Parse the lines of a unified diff (already cut at line ends); same result as `parseUnifiedDiff` of the joined text. */
export function parseUnifiedDiffLines(lines: Iterable<string>, options: UnifiedDiffOptions = {}): DiffFile[] {
  const reader = createUnifiedDiffReader(options);
  for (const line of lines) reader.push(line);
  return reader.finish();
}

/**
 * A unified diff read one line at a time: `push` each line (without its line end), then `finish` for the files.
 * Memory holds the parsed paths and added line numbers, plus at most `MAX_HUNK_HEADERS` hunk header positions per file (a
 * header with a number that is not a safe integer ends the file's kept positions), plus the bounded text of the files
 * `keepText` selects.
 */
export function createUnifiedDiffReader(options: UnifiedDiffOptions = {}): {
  push(line: string): void;
  finish(): DiffFile[];
} {
  const entries: Entry[] = [];
  const keepText = options.keepText;
  const keepAddedText = options.keepAddedText;
  const priorityAddedText = options.priorityAddedText;
  const keepRanges = options.keepRanges;
  /** Code units of added text still allowed across the diff, per budget. */
  const budget = { priority: MAX_PRIORITY_ADDED_TEXT_CHARS, other: MAX_OTHER_ADDED_TEXT_CHARS };
  let current: Entry | undefined;
  let oldRemaining = 0;
  let newRemaining = 0;
  let cursor = 0;
  let oldCursor = 0;
  let hunk: DiffHunk | undefined;

  const start = (): Entry => {
    current = {
      oldPath: null,
      newPath: null,
      status: "modified",
      addedLines: [],
      sawHunk: false,
      binary: false,
      linkMode: undefined,
      removed: 0,
      keep: undefined,
      hunks: [],
      keptLines: 0,
      truncated: false,
      lineCut: false,
      addedLineCut: false,
      tail: "unseen",
      scanner: undefined,
      keepAdded: undefined,
      priority: false,
      addedText: [],
      addedCut: false,
      keepRange: undefined,
      ranges: [],
      rangesCut: false,
      headers: [],
      headerCount: 0,
      headersStopped: false,
      headersCut: false,
    };
    entries.push(current);
    return current;
  };

  /** The paths of an entry as `finish` reports them, or null while it has none. */
  const pathsOf = (e: Entry): { path: string; oldPath: string } | null => {
    const path = e.status === "deleted" ? (e.oldPath ?? e.newPath) : (e.newPath ?? e.oldPath);
    return path === null ? null : { path, oldPath: e.oldPath ?? path };
  };

  const decideKeep = (e: Entry): boolean => {
    if (e.keep === undefined) {
      const paths = pathsOf(e);
      e.keep = keepText !== undefined && paths !== null && keepText(paths);
    }
    return e.keep;
  };

  const decideKeepAdded = (e: Entry): boolean => {
    if (e.keepAdded === undefined) {
      const paths = pathsOf(e);
      e.keepAdded = keepAddedText !== undefined && paths !== null && keepAddedText({ ...paths, linkMode: e.linkMode });
      e.priority = e.keepAdded && priorityAddedText !== undefined && paths !== null && priorityAddedText(paths);
    }
    return e.keepAdded;
  };

  const decideKeepRange = (e: Entry): boolean => {
    if (e.keepRange === undefined) {
      const paths = pathsOf(e);
      e.keepRange = keepRanges !== undefined && paths !== null && keepRanges(paths);
    }
    return e.keepRange;
  };

  /** Record the full text of one added line, within the per-file bound and the diff-wide budget of the file. */
  const keepAddedLine = (e: Entry, line: number, text: string): void => {
    if (e.addedCut) return;
    const which = e.priority ? "priority" : "other";
    const left = budget[which];
    if (e.addedText.length >= MAX_ADDED_TEXT_LINES || left <= 0) {
      e.addedCut = true;
      return;
    }
    if (text.length > left) {
      e.addedCut = true;
      e.addedText.push({ line, text: cutCodeUnits(text, left, { marker: false }) });
      budget[which] = 0;
      return;
    }
    budget[which] = left - text.length;
    e.addedText.push({ line, text });
  };

  /**
   * The tail verdict for one kept added line longer than `MAX_KEPT_LINE_CHARS`, while the entry's verdict is `unseen` or
   * `clean`: the ink test, then (only for a line with ink) the scanner, the bound and the scan, in that order.
   */
  const judgeTail = (e: Entry, text: string): void => {
    // The ink test reads to the end of the line on purpose, with no cap and even once `addedLineCut` is set: a marker
    // behind more than 64 KiB of blanks must not pass for a blank tail. A line with no ink past the cut changes nothing.
    if (!hasInkFrom(text, MAX_KEPT_LINE_CHARS)) return;
    if (e.scanner === undefined) {
      const paths = pathsOf(e);
      e.scanner = paths === null ? null : tailScanFor(paths.path);
    }
    if (e.scanner === null) {
      e.tail = "unscanned";
      return;
    }
    // Tested after the ink test, so a line of blanks over the bound is not taken for a marker.
    if (text.length > MAX_TAIL_SCAN_CHARS) {
      e.tail = "marker";
      return;
    }
    e.tail = e.scanner.scan(text) ? "marker" : "clean";
  };

  /**
   * Record the four numbers of one hunk header exactly as written (a missing count is 1), never the clamped cursors.
   * The first header with a number that is not a safe integer ends the kept list for the file, with no mark (CORE-466).
   */
  const keepHeader = (e: Entry, match: RegExpExecArray): void => {
    e.headerCount++;
    if (e.headerCount > MAX_HUNK_HEADERS) e.headersCut = true;
    const header: DiffHunkHeader = {
      oldStart: Number(match[1]),
      oldLines: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newLines: match[4] === undefined ? 1 : Number(match[4]),
    };
    if (
      !Number.isSafeInteger(header.oldStart) ||
      !Number.isSafeInteger(header.oldLines) ||
      !Number.isSafeInteger(header.newStart) ||
      !Number.isSafeInteger(header.newLines)
    ) {
      e.headersStopped = true;
    }
    if (!e.headersStopped && e.headers.length < MAX_HUNK_HEADERS) e.headers.push(header);
  };

  /** Record one line of the current hunk, within the bounds. */
  const keepLine = (e: Entry, kind: "added" | "removed", line: number, text: string): void => {
    if (hunk === undefined || e.keptLines >= MAX_KEPT_LINES) {
      e.truncated = true;
      return;
    }
    e.keptLines++;
    if (text.length > MAX_KEPT_LINE_CHARS && !e.lineCut) e.lineCut = hasInkFrom(text, MAX_KEPT_LINE_CHARS);
    // Apart from the `lineCut` test above: a long removed line earlier in the file must not stop this one.
    if (kind === "added" && text.length > MAX_KEPT_LINE_CHARS && !e.addedLineCut) {
      e.addedLineCut = hasInkFrom(text, MAX_KEPT_LINE_CHARS);
    }
    if (kind === "added" && text.length > MAX_KEPT_LINE_CHARS && (e.tail === "unseen" || e.tail === "clean")) {
      judgeTail(e, text);
    }
    hunk[kind].push({ line, text: text.length > MAX_KEPT_LINE_CHARS ? text.slice(0, MAX_KEPT_LINE_CHARS) : text });
  };

  const push = (line: string): void => {
    if (current && (oldRemaining > 0 || newRemaining > 0)) {
      const marker = line[0];
      if (marker === "+") {
        if (current.keep) keepLine(current, "added", cursor, line.slice(1));
        if (current.keepAdded) keepAddedLine(current, cursor, line.slice(1));
        current.addedLines.push(cursor++);
        newRemaining--;
        return;
      }
      if (marker === "-") {
        if (current.keep) keepLine(current, "removed", oldCursor, line.slice(1));
        current.removed++;
        oldCursor++;
        oldRemaining--;
        return;
      }
      if (marker === " ") {
        cursor++;
        oldCursor++;
        oldRemaining--;
        newRemaining--;
        return;
      }
      if (marker === "\\") return; // "\ No newline at end of file"
      // Anything else means the hunk was shorter than announced; fall through.
      oldRemaining = 0;
      newRemaining = 0;
    }
    if (line.startsWith("\\")) return;

    if (line.startsWith("diff --git ")) {
      const entry = start();
      const header = parseGitHeader(line.slice("diff --git ".length));
      if (header) {
        entry.oldPath = header.oldPath;
        entry.newPath = header.newPath;
      }
    } else if (line.startsWith("new file mode")) {
      if (current) {
        current.status = "added";
        current.linkMode = linkModeOf(line);
      }
    } else if (line.startsWith("new mode ") || line.startsWith("index ")) {
      // `index a..b 120000`: the mode closes the line when both sides have the same one.
      if (current) current.linkMode ??= linkModeOf(line);
    } else if (line.startsWith("deleted file mode")) {
      if (current) current.status = "deleted";
    } else if (line.startsWith("rename from ")) {
      if (current) {
        current.status = "renamed";
        current.oldPath = unquote(line.slice("rename from ".length));
      }
    } else if (line.startsWith("rename to ")) {
      if (current) {
        current.status = "renamed";
        current.newPath = unquote(line.slice("rename to ".length));
      }
    } else if (line.startsWith("--- ")) {
      const entry = !current || current.sawHunk ? start() : current;
      const path = parseMarkerPath(line.slice(4));
      if (path === null) entry.status = "added";
      else entry.oldPath = path;
    } else if (line.startsWith("+++ ")) {
      const entry = current ?? start();
      const path = parseMarkerPath(line.slice(4));
      if (path === null) entry.status = "deleted";
      else entry.newPath = path;
    } else if ((line.startsWith("Binary files ") && line.endsWith(" differ")) || line === "GIT binary patch") {
      if (current) current.binary = true;
    } else if (line.startsWith("@@ ")) {
      const match = HUNK_HEADER.exec(line);
      if (!match || !current) return;
      current.sawHunk = true;
      keepHeader(current, match);
      oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
      newRemaining = match[4] === undefined ? 1 : Number(match[4]);
      // git writes a start of 0 only for an empty side; a hand-made `+0,N` with lines would number them from 0, and
      // every line number in a report is 1-based.
      oldCursor = Math.max(Number(match[1]), oldRemaining > 0 ? 1 : 0);
      cursor = Math.max(Number(match[3]), newRemaining > 0 ? 1 : 0);
      hunk = undefined;
      decideKeepAdded(current);
      if (decideKeepRange(current)) {
        if (current.ranges.length >= MAX_KEPT_LINES) {
          current.rangesCut = true;
        } else {
          current.ranges.push({ start: Number(match[3]), count: newRemaining });
        }
      }
      if (decideKeep(current)) {
        if (current.hunks.length >= MAX_KEPT_LINES) {
          current.truncated = true;
        } else {
          hunk = { oldStart: oldCursor, newStart: cursor, added: [], removed: [] };
          current.hunks.push(hunk);
        }
      }
    }
  };

  const finish = (): DiffFile[] => {
    const files: DiffFile[] = [];
    for (const e of entries) {
      const path = e.status === "deleted" ? (e.oldPath ?? e.newPath) : (e.newPath ?? e.oldPath);
      if (path === null) continue;
      const clean = e.tail === "clean";
      const words = clean ? e.scanner?.words() : undefined;
      files.push({
        path,
        oldPath: e.oldPath ?? path,
        status: e.status === "deleted" ? "deleted" : e.status,
        addedLines: e.status === "deleted" ? [] : [...new Set(e.addedLines)].sort((a, b) => a - b),
        ...(e.binary ? { binary: true as const } : {}),
        ...(e.linkMode === undefined || e.status === "deleted" ? {} : { linkMode: e.linkMode }),
        ...(e.removed > 0 ? { removedCount: e.removed } : {}),
        hunkHeaders: e.headers,
        ...(e.headersCut ? { hunkHeadersCut: true as const } : {}),
        ...(decideKeep(e) ? { hunks: e.hunks } : {}),
        ...(e.truncated ? { textTruncated: true as const } : {}),
        ...(e.lineCut ? { textLineCut: true as const } : {}),
        ...(e.addedLineCut ? { textAddedLineCut: true as const } : {}),
        ...(clean ? { textAddedTailClean: true as const } : {}),
        ...(words === undefined ? {} : { textAddedTailWords: words }),
        ...(e.status !== "deleted" && decideKeepAdded(e) ? { addedText: e.addedText } : {}),
        ...(e.addedCut ? { addedTextCut: true as const } : {}),
        ...(e.status !== "deleted" && decideKeepRange(e) ? { newRanges: e.ranges } : {}),
        ...(e.status !== "deleted" && e.rangesCut ? { newRangesCut: true as const } : {}),
      });
    }
    return files;
  };

  return { push, finish };
}

/** The link mode the last word of a diff header line names, or undefined for a regular file or no mode. */
function linkModeOf(line: string): DiffLinkMode | undefined {
  if (line.endsWith(" 120000")) return "symlink";
  return line.endsWith(" 160000") ? "submodule" : undefined;
}

/**
 * Whether `text` holds, at index `from` or later, a code unit other than a space, a tab or a carriage return. One pass
 * over the tail, with no copy of it, so a multi-megabyte minified line costs one scan.
 */
function hasInkFrom(text: string, from: number): boolean {
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 13) return true;
  }
  return false;
}

/** `a/foo.ts`, `"b/sp\303\251cial.ts"`, `/dev/null` (-> null). Strips one prefix segment. */
function parseMarkerPath(raw: string): string | null {
  // git appends a tab after paths that contain spaces in some modes.
  const value = unquote(stripTabSuffix(raw));
  if (value === "/dev/null") return null;
  return stripPrefix(value);
}

/**
 * `raw` without its tab suffix, exactly as `raw.replace(/\t.*$/, "")` but in linear time: the cut is at the first tab
 * after the last line terminator (`.` matches none of them), so a run of tabs cannot make it backtrack.
 */
export function stripTabSuffix(raw: string): string {
  let lastBreak = -1;
  for (const terminator of ["\n", "\r", " ", " "]) lastBreak = Math.max(lastBreak, raw.lastIndexOf(terminator));
  const tab = raw.indexOf("\t", lastBreak + 1);
  return tab === -1 ? raw : raw.slice(0, tab);
}

function stripPrefix(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/** Best-effort parse of the `diff --git a/X b/Y` header; later lines override it. */
function parseGitHeader(rest: string): { oldPath: string; newPath: string } | null {
  if (rest.startsWith('"')) {
    const end = closingQuote(rest);
    if (end === -1) return null;
    const oldPath = stripPrefix(unquote(rest.slice(0, end + 1)));
    const newPath = stripPrefix(unquote(rest.slice(end + 2)));
    return { oldPath, newPath };
  }
  // Unquoted: for non-renames both halves are equal, so split in the middle.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " ") {
    const a = stripPrefix(rest.slice(0, half));
    const b = stripPrefix(rest.slice(half + 1));
    if (a === b) return { oldPath: a, newPath: b };
  }
  const split = rest.lastIndexOf(" b/");
  if (split === -1) return null;
  return { oldPath: stripPrefix(rest.slice(0, split)), newPath: stripPrefix(rest.slice(split + 1)) };
}

function closingQuote(s: string): number {
  for (let i = 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i;
  }
  return -1;
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Undo git's C-style path quoting (core.quotePath), decoding octal UTF-8 bytes. */
export function unquote(value: string): string {
  if (!(value.length >= 2 && value.startsWith('"') && value.endsWith('"'))) return value;
  const body = value.slice(1, -1);
  // Build a percent-encoded string, then decode it as UTF-8 in one go. A lone surrogate, which encodeURIComponent
  // refuses, becomes U+FFFD, and a character outside the BMP is taken whole, never one surrogate at a time.
  const text = body.toWellFormed();
  let encoded = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\\") {
      const ch = String.fromCodePoint(text.codePointAt(i) as number);
      encoded += encodeURIComponent(ch);
      i += ch.length - 1;
      continue;
    }
    const octal = /^[0-7]{3}/.exec(text.slice(i + 1))?.[0];
    const next = text[i + 1] ?? "";
    let byte = 92;
    if (octal) {
      byte = Number.parseInt(octal, 8);
      i += 3;
    } else if (next in ESCAPES) {
      byte = ESCAPES[next] as number;
      i += 1;
    }
    encoded += `%${byte.toString(16).padStart(2, "0")}`;
  }
  try {
    return decodeURIComponent(encoded);
  } catch {
    return body;
  }
}
