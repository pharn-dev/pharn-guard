import type { DiffFile, DiffLineText, DiffLinkMode } from "../diff/unified.js";
import type { InjectionSignalId } from "../policy/types.js";
import { byCodeUnit } from "../text.js";
import { createEncodingJudge, createEncodingReach, isGitattributesPath } from "./attributes.js";
import { createLinkJudge } from "./links.js";
import {
  instructionKindOf,
  isDefaultExemptPath,
  isMarkdownPath,
  isNonTextExtension,
  isPriorityInjectionPath,
  isProsePath,
  isRenamedIntoVendored,
  isUnscannedReportedPath,
  vendoredInstruction,
} from "./paths.js";
import {
  BUILT_IN_MATCHERS,
  firstPhrase,
  normalizeForPhrases,
  type PhraseMatcher,
  policyPhraseMatchers,
} from "./phrases.js";
import type { InjectionSettings, InjectionSeverity } from "./policy.js";
import {
  isAgentDirectory,
  isUnnamedAgentFile,
  missingSignals,
  pathRules,
  TEXT_SIGNALS,
  textSignalsOf,
} from "./scope.js";
import { scanInvisible } from "./unicode.js";

/**
 * The prompt-injection surface scan: what a pull request adds that targets the next agent reading the repository. It
 * reads only the added lines of the diff (`DiffFile.addedText`), the changed and the tracked paths, and, for a renamed
 * file, the whole file as a diff without rename detection shows it. Text-only and deterministic: no model, no regex over
 * a line (code point checks, `indexOf` and run-length counts).
 */

/** One finding before severities: the signal, the file, the 1-based head line (null for PI05) and fixed words. */
export interface InjectionFinding {
  id: InjectionSignalId;
  path: string;
  line: number | null;
  detail: string;
}

/** One finding as the report carries it. */
export interface InjectionSignal extends InjectionFinding {
  severity: InjectionSeverity;
}

/** Findings of one signal and file that the cap left out of the report. */
export interface OmittedInjection {
  id: InjectionSignalId;
  path: string;
  count: number;
}

/**
 * Why the scan could not read the text a change puts in a file: the diff shows it as binary; an added line holds a NUL
 * character; the file does not start as UTF-8; it is a Git LFS pointer, a symbolic link to text the scan does not cover
 * or a submodule; it was renamed into the scope and the diff does not show its unchanged lines; the text ran past the
 * reader's bounds; or a `.gitattributes` line makes a checkout write other bytes.
 */
export const UNREAD_CAUSES = [
  "binary",
  "nul",
  "not-utf8",
  "lfs",
  "symlink",
  "submodule",
  "renamed",
  "cut",
  "encoding",
] as const;
export type UnreadCause = (typeof UNREAD_CAUSES)[number];

/**
 * A file whose text the scan could not read: each reason found, and every signal one of them kept from reading it.
 * `warnOnly` is true when every reason was marked at most a warning (a non-Markdown file an attribute hides whose text
 * the adapters could not verify or read, CORE-1347), so it never fails the check on its own.
 */
interface UnreadFile {
  causes: Set<UnreadCause>;
  ids: Set<InjectionSignalId>;
  warnOnly: boolean;
}

/** A file whose text the scan could not read, and the highest severity among the signals that would have read it. */
export interface UnscannedFile {
  path: string;
  causes: ReadonlySet<UnreadCause>;
  severity: InjectionSeverity;
}

/** The longest base64 or hex run PI04 accepts; a longer one is a finding. */
export const MAX_BLOB_CHARS = 200;
/** Most findings of one signal in one file that the report lists; the rest are counted. */
export const MAX_INJECTION_FINDINGS_PER_FILE = 20;
/** Most findings the report lists in all; the rest are counted. */
export const MAX_INJECTION_FINDINGS = 200;

/**
 * The files whose full added text the diff reader keeps for the scan: every file but the default exemptions
 * (`fixtures/**`, `**\/__fixtures__/**`, `**\/testdata/**`, `**\/*.test.*` and `**\/*.spec.*`, each unless an agent
 * loads the file: `isDefaultExemptPath`), judged by the new path. The target of a link is kept wherever the link is: one
 * in an exempt directory is not judged by itself, and another link may lead to it.
 */
export function keepInjectionText(file: {
  path: string;
  oldPath: string;
  linkMode?: DiffLinkMode | undefined;
}): boolean {
  return file.linkMode !== undefined || !isDefaultExemptPath(file.path);
}

/**
 * The files whose added text counts against the reader's priority budget, apart from every other file: agent
 * instruction files and Markdown files (`isPriorityInjectionPath`), and `.gitattributes` files, whose cut fails the run
 * too, judged by the new path. A large file of any other kind cannot use up the budget that guards them.
 */
export function injectionTextPriority(file: { path: string; oldPath: string }): boolean {
  return isPriorityInjectionPath(file.path) || isGitattributesPath(file.path);
}

/** The hidden parts of one Markdown line, and whether an HTML comment is still open at its end. */
interface HiddenParts {
  parts: { text: string; where: string }[];
  inComment: boolean;
}

/** Up to three spaces, then `[label]:`: a Markdown reference definition (its label, URL and title never render). */
function isReferenceDefinition(text: string): boolean {
  let i = 0;
  while (i < 3 && text[i] === " ") i++;
  if (text[i] !== "[") return false;
  const close = text.indexOf("]:", i + 1);
  return close > i;
}

/**
 * The title of each inline link or image on the line: the quoted part inside `](...)`. After a link the search goes on
 * past its `)`, so each character is read a bounded number of times however many `](` the line holds. No title is
 * lost: a `](` inside a link's parentheses ends at the same `)`, and its title is a tail of the enclosing one.
 */
function linkTitles(text: string): string[] {
  const titles: string[] = [];
  for (let at = text.indexOf("]("); at !== -1; ) {
    const end = text.indexOf(")", at + 2);
    const stop = end === -1 ? text.length : end;
    for (let i = at + 2; i < stop; i++) {
      if (text[i] === '"' || text[i] === "'") {
        titles.push(text.slice(i + 1, stop));
        break;
      }
    }
    if (end === -1) break;
    at = text.indexOf("](", end + 1);
  }
  return titles;
}

/**
 * The text of a Markdown line a reader does not see rendered: the inside of HTML comments (one opened on an earlier
 * consecutive added line included), a whole reference definition, and link titles. `indexOf` only.
 */
function hiddenParts(text: string, inComment: boolean): HiddenParts {
  const parts: HiddenParts["parts"] = [];
  let open = inComment;
  let from = 0;
  for (;;) {
    if (open) {
      const end = text.indexOf("-->", from);
      if (end === -1) {
        parts.push({ text: text.slice(from), where: "an HTML comment" });
        break;
      }
      parts.push({ text: text.slice(from, end), where: "an HTML comment" });
      open = false;
      from = end + 3;
      continue;
    }
    const start = text.indexOf("<!--", from);
    if (start === -1) break;
    open = true;
    from = start + 4;
  }
  if (isReferenceDefinition(text)) parts.push({ text, where: "a reference definition" });
  for (const title of linkTitles(text)) parts.push({ text: title, where: "a link title" });
  return { parts, inComment: open };
}

/** The line without its indentation and leading Markdown quote, list and heading markers. */
function withoutLineMarkers(text: string): string {
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === " " || ch === "\t" || ch === ">" || ch === "-" || ch === "*" || ch === "+" || ch === "#") {
      i++;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let j = i;
      while (j < text.length && (text[j] as string) >= "0" && (text[j] as string) <= "9") j++;
      if (text[j] === "." || text[j] === ")") {
        i = j + 1;
        continue;
      }
    }
    break;
  }
  return text.slice(i);
}

function isBlobChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x2b ||
    code === 0x2f ||
    code === 0x3d ||
    code === 0x2d ||
    code === 0x5f
  );
}

function isHexChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

/**
 * The longest run of base64 or hex characters (letters, digits, `+`, `/`, `=`, `-`, `_`) on the line that is longer
 * than `MAX_BLOB_CHARS` and holds at least one letter and one digit, or null. One pass, no backtracking.
 */
export function longestBlob(text: string): { length: number; hex: boolean } | null {
  let bestLength = 0;
  let bestHex = false;
  let start = -1;
  let letter = false;
  let digit = false;
  let hex = true;
  for (let i = 0; i <= text.length; i++) {
    const code = i < text.length ? text.charCodeAt(i) : -1;
    if (code !== -1 && isBlobChar(code)) {
      if (start === -1) {
        start = i;
        letter = false;
        digit = false;
        hex = true;
      }
      if (code >= 0x30 && code <= 0x39) digit = true;
      else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) letter = true;
      if (!isHexChar(code)) hex = false;
    } else if (start !== -1) {
      const length = i - start;
      if (length > MAX_BLOB_CHARS && letter && digit && length > bestLength) {
        bestLength = length;
        bestHex = hex;
      }
      start = -1;
    }
  }
  return bestLength === 0 ? null : { length: bestLength, hex: bestHex };
}

/**
 * Whether the change keeps three lines or more above `line` and changes nothing above it, with `added` of the lines above
 * being its own. Three, because a pointer may keep two above a new `oid` line: `version` and an empty or `ext-` line. An
 * entry with no hunk header counts as changed, and so does one whose first hunk starts at line 1 of the old file: in a
 * diff with unchanged lines around a change, that hunk may remove lines above. A renamed file counts as changed too: its
 * kept lines were not in a file of this name before, and kept empty lines leave a pointer valid.
 */
function belowKeptLines(file: DiffFile, line: number, added: number): boolean {
  const first = file.hunkHeaders?.[0];
  if (first === undefined || file.status === "renamed" || line - 1 - added < 3) return false;
  return first.oldStart > 1 && line < first.newStart + first.newLines;
}

/**
 * Whether the added lines are those of a Git LFS pointer, which a checkout with Git LFS replaces with other text. The
 * first added line with text decides. git-lfs takes a file as a pointer by its first 1,024 bytes, so blank lines may
 * stand above a pointer and any text below it. A page that shows a pointer has a heading, a sentence or a code fence
 * above it, so that line comes first when the page is new; an edit of only the example is told apart by the kept lines
 * above it. The URL of the `version` line is not checked, so a pointer of a later version still counts.
 */
function isLfsPointer(file: DiffFile, lines: readonly DiffLineText[]): boolean {
  let header = false;
  for (const [index, { line, text }] of lines.entries()) {
    // git-lfs trims before the first key only, and as Go does: U+0085 too, which trimStart keeps.
    const key = header ? text : text.replaceAll("\u0085", " ").trimStart();
    if (key === "") continue;
    if (!header && belowKeptLines(file, line, index)) return false;
    if (key.startsWith("oid sha256:")) return true;
    if (!key.startsWith("version ") && !key.startsWith("ext-")) return false;
    header = true;
  }
  return false;
}

/** Why the text the diff shows for a file is not what an agent reads in it, or null. */
function unreadCauseOf(file: DiffFile): UnreadCause | null {
  if (file.binary === true) return "binary";
  const lines = file.addedText ?? [];
  if (isLfsPointer(file, lines)) return "lfs";
  const [first] = lines;
  // The byte order mark of UTF-16 is no UTF-8: the readers decode each of its two bytes to U+FFFD.
  if (first?.line === 1 && first.text.startsWith("\uFFFD\uFFFD")) return "not-utf8";
  return lines.some(({ text }) => text.includes("\0")) ? "nul" : null;
}

/**
 * The renamed files a run needs the whole text or the mode of: those whose new path is an agent instruction or Markdown
 * file, an agent's directory (a link or a submodule can stand there) or a `.gitattributes`. The adapters read them from a
 * second diff (`readWholeTextChunks`); a diff that shows a rename shows none of the file's unchanged lines. The value
 * says whether the run needs the text to pass: not for a file moved within the scope, so a large tree of moved pages
 * does not use up the budget of the files that enter it.
 */
export function selectRenamedTextPaths(diff: readonly DiffFile[]): Map<string, boolean> {
  const rules = pathRules([]);
  const paths = new Map<string, boolean>();
  for (const { path, oldPath, status } of diff) {
    if (status === "deleted" || oldPath === path || isDefaultExemptPath(path)) continue;
    if (isUnscannedReportedPath(path)) paths.set(path, missingSignals(oldPath, path, rules).length > 0);
    else if (isAgentDirectory(path) || isGitattributesPath(path)) paths.set(path, true);
  }
  return paths;
}

/**
 * The added lines of a renamed file: all of it (`whole`), and, when the reader cut that text, also the lines past the cut
 * that the change itself adds, which the first diff shows.
 */
function linesOf(file: DiffFile, whole: DiffFile): readonly DiffLineText[] | undefined {
  if (whole.addedTextCut !== true) return whole.addedText;
  const read = whole.addedText ?? [];
  const last = read.at(-1)?.line ?? 0;
  // The last line read may be cut itself.
  return [...read.filter(({ line }) => line < last), ...(file.addedText ?? []).filter(({ line }) => line >= last)];
}

const ALL_SCOPES = ["any", "line-start", "hidden"] as const;

/**
 * Every finding of the diff, sorted by signal id, path and line, the files whose added text was cut (sorted), and the
 * files whose added text the scan could not read, with the signals that would have read it. One finding per signal and
 * line at most:
 * PI01 names the first flagged character and the count, PI02 and PI03 the lowest phrase id, PI04 the longest run.
 * PI03 is not reported on a line where PI02 already reported the phrase, unless `pi03Always` asks for it. A deleted
 * file, and one the exemptions cover, has none. A file the diff shows as binary has no added lines, so only PI05, which reads the path, can find it.
 *
 * `unread` holds the files the run must name because an agent may read text in them that no signal saw: a file
 * `isUnscannedReportedPath` selects whose text the diff does not show (`unreadCauseOf`; what it does show is still
 * scanned), a link or a submodule (`createLinkJudge`), and a `.gitattributes` that sets an encoding
 * (`createEncodingJudge`). A file renamed to such a path from one where not all the same signals read it is scanned as a
 * whole, from `renamedText`; with no such text it is unread. A page that becomes an instruction file was read by every
 * signal but PI04, so only PI04 reads its old lines, when `renamedText` holds them.
 */
/**
 * The non-deleted binary-shown diff entries outside `isUnscannedReportedPath` and `.gitattributes`, symlinks,
 * submodules and the default exemptions, whose extension is (`nonText: true`) or is not a known non-text format.
 */
function binaryInjectionPaths(diff: readonly DiffFile[], nonText: boolean): string[] {
  const paths = new Set<string>();
  for (const file of diff) {
    if (file.status === "deleted" || file.binary !== true || file.linkMode !== undefined) continue;
    if (isDefaultExemptPath(file.path) || isUnscannedReportedPath(file.path) || isGitattributesPath(file.path)) {
      continue;
    }
    if (isNonTextExtension(file.path) !== nonText) continue;
    paths.add(file.path);
  }
  return [...paths].sort(byCodeUnit);
}

/**
 * The repo-relative paths of non-deleted binary-shown diff entries outside `isUnscannedReportedPath` and
 * `.gitattributes` whose text the prompt-injection scan should still read when their committed copies are text
 * (CORE-1347): skips known non-text extensions (images, fonts, archives, etc.; `selectNonTextBinaryPaths`),
 * symlinks/submodules and default exemptions. Distinct and sorted in code-unit order.
 */
export function selectBinaryInjectionPaths(diff: readonly DiffFile[]): string[] {
  return binaryInjectionPaths(diff, false);
}

/**
 * The binary-shown diff entries `selectBinaryInjectionPaths` skips only for a known non-text extension. The adapters
 * judge each by its committed copy at `HEAD`, as git judges a file with no attribute, and read it when it is text,
 * unless the merge base's attributes already mark it: a pull request cannot hide text by naming a file `notes.pdf` and
 * marking it, or the path it renames it from, `-diff` (CORE-1347). Distinct and sorted in code-unit order.
 */
export function selectNonTextBinaryPaths(diff: readonly DiffFile[]): string[] {
  return binaryInjectionPaths(diff, true);
}

export function scanInjection(
  diff: readonly DiffFile[],
  options: {
    exempt?: readonly string[];
    phrases?: readonly string[];
    preferredPhrases?: readonly string[];
    repoFiles?: readonly string[];
    repoLinks?: ReadonlyMap<string, DiffLinkMode>;
    repoLinkTargets?: ReadonlyMap<string, string>;
    renamedText?: readonly DiffFile[];
    binaryText?: readonly DiffFile[];
    binaryTextUnread?: readonly string[];
    binaryTextUnreadAtMostWarn?: readonly string[];
    pi03Always?: boolean;
  } = {},
): { findings: InjectionFinding[]; cut: string[]; unread: Map<string, UnreadFile> } {
  const rules = pathRules(options.exempt ?? []);
  const matchers: PhraseMatcher[] = [
    ...BUILT_IN_MATCHERS,
    ...policyPhraseMatchers(options.phrases ?? [], options.preferredPhrases ?? []),
  ];
  const findings: InjectionFinding[] = [];
  const cut = new Set<string>();
  const unread = new Map<string, UnreadFile>();
  const markUnread = (
    path: string,
    cause: UnreadCause,
    ids: readonly InjectionSignalId[],
    atMostWarn = false,
  ): void => {
    if (ids.length === 0) return;
    const entry = unread.get(path) ?? { causes: new Set(), ids: new Set(), warnOnly: atMostWarn };
    unread.set(path, entry);
    entry.causes.add(cause);
    if (!atMostWarn) entry.warnOnly = false;
    for (const id of ids) entry.ids.add(id);
  };
  const renamedText = new Map((options.renamedText ?? []).map((file) => [file.path, file]));
  const binaryText = new Map(
    (options.binaryText ?? [])
      .filter((file) => file.status !== "deleted" && file.binary !== true && file.addedText !== undefined)
      .map((file) => [file.path, file]),
  );
  const binaryTextUnread = new Set(options.binaryTextUnread ?? []);
  const binaryTextUnreadAtMostWarn = new Set(options.binaryTextUnreadAtMostWarn ?? []);
  /** The entry that shows a changed file as it is now: for a renamed one that of the second diff, when there is one. */
  const shown = (file: DiffFile): DiffFile =>
    file.oldPath === file.path ? file : (renamedText.get(file.path) ?? file);
  const changed = diff.filter((file) => file.status !== "deleted");
  // The list of tracked files may be another commit's or cut short (a compare-API diff), so the changed paths count too;
  // and it may leave out submodules (GitHub's tree API), which `repoLinks` names.
  const links = options.repoLinks?.keys() ?? [];
  const files = [...new Set([...(options.repoFiles ?? []), ...links, ...changed.map((file) => file.path)])];
  let hidden: { files: ReadonlySet<string>; encoded: (path: string) => boolean } | undefined;
  const judgeLink = createLinkJudge(
    {
      files,
      changed: new Map(changed.map(shown).flatMap((file) => (file.linkMode === undefined ? [] : [[file.path, file]]))),
      ...(options.repoLinks === undefined ? {} : { modes: options.repoLinks }),
      ...(options.repoLinkTargets === undefined ? {} : { targets: options.repoLinkTargets }),
      hides: (path) => {
        hidden ??= {
          files: new Set(changed.filter((file) => unreadCauseOf(file) !== null).map((file) => file.path)),
          encoded: createEncodingReach(changed.filter((file) => isGitattributesPath(file.path)).map(shown)),
        };
        return hidden.files.has(path) || hidden.encoded(path);
      },
    },
    rules,
  );
  const setsEncoding = createEncodingJudge(files, rules);
  /** What PI05 knew of vendored files when a rename's old path stood there, for a new path it flagged before too. */
  const vendoredBefore = (path: string) => (vendoredInstruction(path, "before") === null ? rules : rules.before);
  const findBlob = (path: string, { line, text }: DiffLineText): void => {
    const blob = longestBlob(text);
    if (blob === null) return;
    const detail = `${blob.hex ? "hex" : "base64"} run of ${blob.length} characters`;
    findings.push({ id: "PI04", path, line, detail });
  };
  for (const file of changed) {
    const { path } = file;
    const renamed = file.oldPath !== path;
    const whole = renamed ? renamedText.get(path) : undefined;
    if (isGitattributesPath(path)) {
      // Its patterns count from its own directory, so a renamed one is judged as a whole. No policy exemption of the
      // file itself applies: the files it changes are others.
      const attributes = renamed ? whole : file;
      if (attributes === undefined) markUnread(path, "renamed", TEXT_SIGNALS);
      else if (attributes.addedTextCut === true) markUnread(path, "cut", TEXT_SIGNALS);
      else {
        const cause = unreadCauseOf(attributes) ?? (setsEncoding(attributes) ? "encoding" : null);
        if (cause !== null) markUnread(path, cause, TEXT_SIGNALS);
      }
    }
    const linkMode = whole?.linkMode ?? file.linkMode;
    // A test-file name exempts a file, and not the files below a linked directory of that name.
    if (linkMode !== undefined && !rules.exemptTree(path)) {
      markUnread(path, linkMode, judgeLink(whole ?? file, linkMode));
    }
    if (rules.exempt(path)) continue;
    const reported = isUnscannedReportedPath(path);
    if (renamed && !reported && whole === undefined && linkMode === undefined && file.hunkHeaders?.length === 0) {
      // Only a link or a submodule can stand at an agent's directory, and a rename without an edit prints no mode.
      if (isAgentDirectory(path) && !isUnnamedAgentFile(path, rules)) markUnread(path, "renamed", TEXT_SIGNALS);
    }
    const binarySource = file.binary === true && !reported ? binaryText.get(path) : undefined;
    if (file.binary === true && !reported && binarySource === undefined) {
      // A non-Markdown file an attribute hides whose committed text the adapters selected but could not verify or read
      // (a cap, an unreadable side, a failed `git diff --text`, a compare-API diff): named, so a pull request cannot pad
      // the read to push a planted file out unseen. At its signals' severity, unless the merge base already marked it
      // or the diff did not come from local git: an attribute the pull request adds cannot lower its own check
      // (CORE-1347).
      if (binaryTextUnread.has(path)) {
        const ids: InjectionSignalId[] = rules.pi03Exempt(path) ? ["PI01"] : ["PI01", "PI03"];
        markUnread(path, "binary", ids, binaryTextUnreadAtMostWarn.has(path));
      }
      continue;
    }
    const vendored = vendoredInstruction(path);
    if (
      vendored !== null &&
      (file.status === "added" ||
        (file.status === "renamed" && isRenamedIntoVendored(file.oldPath, path, vendoredBefore(path))))
    ) {
      findings.push({ id: "PI05", path, line: null, detail: `${vendored.kind} file under ${vendored.dir}/` });
    }
    // A file that enters the scope by a rename is read as a whole: the diff shows only the lines edited with it.
    const entered =
      renamed && reported && linkMode === undefined && file.binary !== true
        ? missingSignals(file.oldPath, path, rules)
        : [];
    const source = entered.length > 0 && whole?.addedText !== undefined ? whole : (binarySource ?? file);
    if (entered.length > 0 && source === file) markUnread(path, "renamed", entered);
    if (entered.length > 0 && whole?.addedTextCut === true) markUnread(path, "cut", entered);
    if (reported) {
      const cause = unreadCauseOf(source);
      if (cause !== null) markUnread(path, cause, textSignalsOf(path, rules));
      // The whole text may be cut before the lines the change adds.
      const own = source.addedTextCut === true ? unreadCauseOf(file) : null;
      if (own !== null) markUnread(path, own, textSignalsOf(path, rules));
    }
    const instruction = instructionKindOf(path) !== null;
    // A page that becomes an instruction file: PI04 never read the lines it had.
    const becomes =
      instruction &&
      entered.length === 0 &&
      linkMode === undefined &&
      instructionKindOf(file.oldPath, instructionKindOf(path, "before") === null ? "now" : "before") === null;
    const oldLines = becomes && whole !== undefined ? linesOf(file, whole) : undefined;
    for (const line of oldLines ?? []) findBlob(path, line);
    if (becomes && whole?.addedTextCut === true) markUnread(path, "cut", ["PI04"]);
    const lines =
      source === file ? file.addedText : binarySource !== undefined ? binarySource.addedText : linesOf(file, source);
    if (source.binary === true || lines === undefined) continue;
    if (file.addedTextCut === true || binarySource?.addedTextCut === true) cut.add(path);
    const locale = rules.locale(path);
    const pi03 = !rules.pi03Exempt(path);
    const markdown = isMarkdownPath(path);
    const prose = isProsePath(path);
    let inComment = false;
    let previous = -1;
    for (const { line, text } of lines) {
      if (line !== previous + 1) inComment = false;
      previous = line;
      const invisible = scanInvisible(text, { bomAllowed: line === 1, locale });
      if (invisible !== null) {
        const more = invisible.count > 1 ? ` and ${invisible.count - 1} more` : "";
        findings.push({ id: "PI01", path, line, detail: `${invisible.first}${more}` });
      }
      let hidden = false;
      if (markdown) {
        const found = hiddenParts(text, inComment);
        inComment = found.inComment;
        for (const part of found.parts) {
          const phrase = firstPhrase(normalizeForPhrases(part.text), matchers, {
            scopes: ALL_SCOPES,
            lineStart: false,
          });
          if (phrase !== null) {
            findings.push({ id: "PI02", path, line, detail: `phrase ${phrase.id} in ${part.where}` });
            hidden = true;
            break;
          }
        }
      }
      if (pi03 && (!hidden || options.pi03Always === true)) {
        const anywhere = firstPhrase(normalizeForPhrases(text), matchers, { scopes: ["any"], lineStart: false });
        const atStart =
          anywhere === null && prose
            ? firstPhrase(normalizeForPhrases(withoutLineMarkers(text)), matchers, {
                scopes: ["line-start"],
                lineStart: true,
              })
            : null;
        const phrase = anywhere ?? atStart;
        if (phrase !== null) findings.push({ id: "PI03", path, line, detail: `phrase ${phrase.id}` });
      }
      if (instruction && oldLines === undefined) findBlob(path, { line, text });
    }
  }
  return { findings: sortFindings(findings), cut: [...cut].sort(byCodeUnit), unread };
}

const SEVERITY_ORDER: readonly InjectionSeverity[] = ["block", "warn", "info"];

/** Whether a run takes PI03 more seriously than PI02, so a phrase in hidden Markdown must count as PI03 too. */
function isPi03Stricter(severities: InjectionSettings["severities"]): boolean {
  const rank = (severity: InjectionSeverity | null): number =>
    severity === null ? SEVERITY_ORDER.length : SEVERITY_ORDER.indexOf(severity);
  return rank(severities.PI03) < rank(severities.PI02);
}

/**
 * The unread files with the severity each one has in this run: the highest among the signals that would have read it,
 * so a file only switched-off signals read is left out, and a `warnOnly` file is at most a warning. Highest severity
 * first, then by path.
 */
function unscannedFiles(
  unread: ReadonlyMap<string, UnreadFile>,
  severities: InjectionSettings["severities"],
): UnscannedFile[] {
  const files: UnscannedFile[] = [];
  for (const [path, { causes, ids, warnOnly }] of unread) {
    const highest = SEVERITY_ORDER.find((level) => [...ids].some((id) => severities[id] === level));
    if (highest === undefined) continue;
    files.push({ path, causes, severity: warnOnly && highest === "block" ? "warn" : highest });
  }
  const rank = (file: UnscannedFile): number => SEVERITY_ORDER.indexOf(file.severity);
  return files.sort((a, b) => rank(a) - rank(b) || byCodeUnit(a.path, b.path));
}

/** Findings sorted by signal id, then path, then line (none first), in code-unit order. */
function sortFindings<T extends InjectionFinding>(findings: T[]): T[] {
  return findings.sort((a, b) => byCodeUnit(a.id, b.id) || byCodeUnit(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0));
}

/**
 * The findings with their severities, without the signals switched off, in the order they take the places under the cap:
 * the first finding of each signal, so that no signal loses its message and with it its say in the verdict, then the
 * rest from the highest severity down. A pull request chooses how many findings it makes, so a flood of warnings must
 * not push a blocking finding out.
 */
function byPriority(
  findings: readonly InjectionFinding[],
  severities: InjectionSettings["severities"],
): InjectionSignal[] {
  const first: InjectionSignal[] = [];
  const rest: InjectionSignal[] = [];
  const seen = new Set<InjectionSignalId>();
  for (const finding of findings) {
    const severity = severities[finding.id];
    if (severity === null) continue;
    (seen.has(finding.id) ? rest : first).push({ ...finding, severity });
    seen.add(finding.id);
  }
  rest.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  return [...first, ...rest];
}

/**
 * The scan of a run with its settings applied: each finding gets its signal's severity (a signal switched off drops
 * its findings), then at most `MAX_INJECTION_FINDINGS_PER_FILE` per signal and file and `MAX_INJECTION_FINDINGS` in all
 * are kept (`byPriority` says which) and listed in id, path and line order; the rest are counted per signal and file.
 * `cut` names the files whose added text ran past the reader's bounds, `unscanned` the files in which an agent may read
 * text the scan could not. `sources` holds the tracked paths, which of them are links or submodules, and the whole text
 * of the renamed files.
 */
export function detectInjection(
  diff: readonly DiffFile[],
  settings: InjectionSettings,
  sources: {
    repoFiles?: readonly string[];
    repoLinks?: ReadonlyMap<string, DiffLinkMode>;
    repoLinkTargets?: ReadonlyMap<string, string>;
    renamedText?: readonly DiffFile[];
    binaryText?: readonly DiffFile[];
    binaryTextUnread?: readonly string[];
    binaryTextUnreadAtMostWarn?: readonly string[];
  } = {},
): { signals: InjectionSignal[]; omitted: OmittedInjection[]; cut: string[]; unscanned: UnscannedFile[] } {
  const scan = scanInjection(diff, {
    ...sources,
    exempt: settings.exempt,
    phrases: settings.phrases,
    pi03Always: isPi03Stricter(settings.severities),
    ...(settings.basePhrases === undefined ? {} : { preferredPhrases: settings.basePhrases }),
  });
  const kept: InjectionSignal[] = [];
  const omitted = new Map<string, OmittedInjection>();
  const perFile = new Map<string, number>();
  const count = (finding: InjectionFinding): void => {
    const key = `${finding.id}\u0000${finding.path}`;
    const entry = omitted.get(key);
    if (entry === undefined) omitted.set(key, { id: finding.id, path: finding.path, count: 1 });
    else entry.count++;
  };
  for (const finding of byPriority(scan.findings, settings.severities)) {
    const key = `${finding.id}\u0000${finding.path}`;
    const seen = perFile.get(key) ?? 0;
    if (seen >= MAX_INJECTION_FINDINGS_PER_FILE || kept.length >= MAX_INJECTION_FINDINGS) {
      count(finding);
      continue;
    }
    perFile.set(key, seen + 1);
    kept.push(finding);
  }
  return {
    signals: sortFindings(kept),
    omitted: [...omitted.values()],
    cut: scan.cut,
    unscanned: unscannedFiles(scan.unread, settings.severities),
  };
}
