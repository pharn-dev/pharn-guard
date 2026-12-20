import type { DiffFile, DiffLineText } from "../diff/unified.js";
import type { InjectionSignalId } from "../policy/types.js";
import { byCodeUnit } from "../text.js";
import {
  anyGlob,
  DEFAULT_PI03_EXEMPT,
  instructionKindOf,
  isDefaultExemptPath,
  isMarkdownPath,
  isPriorityInjectionPath,
  isProsePath,
  isRenamedIntoVendored,
  isUnscannedReportedPath,
  LOCALE_PATHS,
  outsideAgentDirs,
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
import { scanInvisible } from "./unicode.js";

/**
 * The prompt-injection surface scan: what a pull request adds that targets the next agent reading the repository. It
 * reads only the added lines of the diff (`DiffFile.addedText`) and the changed paths; nothing else is read. Text-only
 * and deterministic: no model, no regex over a line (code point checks, `indexOf` and run-length counts).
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

/** A file whose added text the scan could not read, and the highest severity among the signals that would have read it. */
export interface UnscannedFile {
  path: string;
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
 * loads the file: `isDefaultExemptPath`), judged by the new path.
 */
export function keepInjectionText(file: { path: string; oldPath: string }): boolean {
  return !isDefaultExemptPath(file.path);
}

/**
 * The files whose added text counts against the reader's priority budget, apart from every other file: agent
 * instruction files and Markdown files (`isPriorityInjectionPath`), judged by the new path. A large file of any other
 * kind cannot use up the budget that guards them.
 */
export function injectionTextPriority(file: { path: string; oldPath: string }): boolean {
  return isPriorityInjectionPath(file.path);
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
 * The effective path checks of a run: the default exemptions (`isDefaultExemptPath`, the same predicate the diff
 * reader uses) and an app policy's exempt globs, which apply to every path as written.
 */
interface PathRules {
  exempt: (path: string) => boolean;
  pi03Exempt: (path: string) => boolean;
  locale: (path: string) => boolean;
}

function pathRules(extraExempt: readonly string[]): PathRules {
  const policyExempt = anyGlob(extraExempt);
  const exempt = (path: string): boolean => isDefaultExemptPath(path) || policyExempt(path);
  const pi03Only = outsideAgentDirs(DEFAULT_PI03_EXEMPT);
  const locale = outsideAgentDirs(LOCALE_PATHS);
  return { exempt, pi03Exempt: (path) => pi03Only(path) || locale(path), locale };
}

/** The signals that read the added text of a file at `path`. PI05 is not one: it reads the path only. */
function textSignalsOf(path: string, rules: PathRules): InjectionSignalId[] {
  const ids: InjectionSignalId[] = ["PI01"];
  if (isMarkdownPath(path)) ids.push("PI02");
  if (!rules.pi03Exempt(path)) ids.push("PI03");
  if (instructionKindOf(path) !== null) ids.push("PI04");
  return ids;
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

const ALL_SCOPES = ["any", "line-start", "hidden"] as const;

/**
 * Every finding of the diff, sorted by signal id, path and line, the files whose added text was cut (sorted), and the
 * files whose added text the scan could not read, with the signals that would have read it. One finding per signal and
 * line at most:
 * PI01 names the first flagged character and the count, PI02 and PI03 the lowest phrase id, PI04 the longest run.
 * PI03 is not reported on a line where PI02 already reported the phrase, unless `pi03Always` asks for it. A deleted file,
 * and one the exemptions cover, has none. A file the diff shows as binary has no added lines, so only PI05, which reads the path, can find it. A file
 * `isUnscannedReportedPath` selects is `unread` when it is so shown; when an added line holds a NUL character: a `diff`
 * attribute makes git print UTF-16 text, whose letters a NUL separates, so no phrase or character check matches it; and
 * when the change makes it a Git LFS pointer (`isLfsPointer`), whose lines are still scanned.
 */
export function scanInjection(
  diff: readonly DiffFile[],
  options: {
    exempt?: readonly string[];
    phrases?: readonly string[];
    preferredPhrases?: readonly string[];
    pi03Always?: boolean;
  } = {},
): { findings: InjectionFinding[]; cut: string[]; unread: Map<string, InjectionSignalId[]> } {
  const rules = pathRules(options.exempt ?? []);
  const matchers: PhraseMatcher[] = [
    ...BUILT_IN_MATCHERS,
    ...policyPhraseMatchers(options.phrases ?? [], options.preferredPhrases ?? []),
  ];
  const findings: InjectionFinding[] = [];
  const cut = new Set<string>();
  const unread = new Map<string, InjectionSignalId[]>();
  for (const file of diff) {
    if (file.status === "deleted") continue;
    const { path } = file;
    if (rules.exempt(path)) continue;
    const reported = isUnscannedReportedPath(path);
    if (file.binary === true && !reported) continue;
    const vendored = vendoredInstruction(path);
    if (
      vendored !== null &&
      (file.status === "added" || (file.status === "renamed" && isRenamedIntoVendored(file.oldPath, path)))
    ) {
      findings.push({ id: "PI05", path, line: null, detail: `${vendored.kind} file under ${vendored.dir}/` });
    }
    if (file.binary === true) {
      unread.set(path, textSignalsOf(path, rules));
      continue;
    }
    const lines = file.addedText;
    if (lines === undefined) continue;
    if (file.addedTextCut === true) cut.add(path);
    if (reported && isLfsPointer(file, lines)) unread.set(path, textSignalsOf(path, rules));
    const locale = rules.locale(path);
    const pi03 = !rules.pi03Exempt(path);
    const markdown = isMarkdownPath(path);
    const prose = isProsePath(path);
    const instruction = instructionKindOf(path) !== null;
    let inComment = false;
    let previous = -1;
    for (const { line, text } of lines) {
      if (line !== previous + 1) inComment = false;
      previous = line;
      if (reported && !unread.has(path) && text.includes("\0")) unread.set(path, textSignalsOf(path, rules));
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
      if (instruction) {
        const blob = longestBlob(text);
        if (blob !== null) {
          findings.push({
            id: "PI04",
            path,
            line,
            detail: `${blob.hex ? "hex" : "base64"} run of ${blob.length} characters`,
          });
        }
      }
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
 * so a file only switched-off signals read is left out. Highest severity first, then by path.
 */
function unscannedFiles(
  unread: ReadonlyMap<string, readonly InjectionSignalId[]>,
  severities: InjectionSettings["severities"],
): UnscannedFile[] {
  const files: UnscannedFile[] = [];
  for (const [path, ids] of unread) {
    const severity = SEVERITY_ORDER.find((level) => ids.some((id) => severities[id] === level));
    if (severity !== undefined) files.push({ path, severity });
  }
  const rank = (file: UnscannedFile): number => SEVERITY_ORDER.indexOf(file.severity);
  return files.sort((a, b) => rank(a) - rank(b) || byCodeUnit(a.path, b.path));
}

/** Findings sorted by signal id, then path, then line (none first), in code-unit order. */
function sortFindings<T extends InjectionFinding>(findings: T[]): T[] {
  return findings.sort((a, b) => byCodeUnit(a.id, b.id) || byCodeUnit(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0));
}

/**
 * The scan of a run with its settings applied: each finding gets its signal's severity (a signal switched off drops
 * its findings), then at most `MAX_INJECTION_FINDINGS_PER_FILE` per signal and file and `MAX_INJECTION_FINDINGS` in all
 * are kept, in id, path and line order; the rest are counted per signal and file. `cut` names the files whose added
 * text ran past the reader's bounds, `unscanned` the agent instruction and Markdown files whose added text the scan
 * could not read.
 */
export function detectInjection(
  diff: readonly DiffFile[],
  settings: InjectionSettings,
): { signals: InjectionSignal[]; omitted: OmittedInjection[]; cut: string[]; unscanned: UnscannedFile[] } {
  const scan = scanInjection(diff, {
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
  for (const finding of scan.findings) {
    const severity = settings.severities[finding.id];
    if (severity === null) continue;
    const key = `${finding.id}\u0000${finding.path}`;
    const seen = perFile.get(key) ?? 0;
    if (seen >= MAX_INJECTION_FINDINGS_PER_FILE || kept.length >= MAX_INJECTION_FINDINGS) {
      count(finding);
      continue;
    }
    perFile.set(key, seen + 1);
    kept.push({ ...finding, severity });
  }
  return {
    signals: kept,
    omitted: [...omitted.values()],
    cut: scan.cut,
    unscanned: unscannedFiles(scan.unread, settings.severities),
  };
}
