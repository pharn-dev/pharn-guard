import { MAX_ADDED_TEXT_CHARS, MAX_ADDED_TEXT_LINES } from "../diff/unified.js";
import type { InjectionSignalId } from "../policy/types.js";
import { codeSpan, type Message, type MessageCode } from "../report.js";
import { INJECTION_SIGNAL_IDS } from "./policy.js";
import {
  type InjectionSignal,
  injectionTextPriority,
  type OmittedInjection,
  UNREAD_CAUSES,
  type UnreadCause,
  type UnscannedFile,
} from "./scan.js";

/** The most locations one message names; the rest are counted. */
const MAX_LOCATIONS = 5;
/** The most files the truncated or the unscanned message names; the rest are counted. */
const MAX_FILES = 5;

const CODES: Readonly<Record<InjectionSignalId, MessageCode>> = {
  PI01: "INJECTION_PI01",
  PI02: "INJECTION_PI02",
  PI03: "INJECTION_PI03",
  PI04: "INJECTION_PI04",
  PI05: "INJECTION_PI05",
};

/** What each signal found, as the start of its message. Fixed words. */
const SENTENCES: Readonly<Record<InjectionSignalId, string>> = {
  PI01: "This change adds invisible or bidirectional Unicode characters, which can hide text from a reviewer or reorder what an agent reads (PI01)",
  PI02: "This change adds hidden Markdown text (an HTML comment, a link title or a reference definition) that addresses an agent (PI02)",
  PI03: "This change adds known prompt-injection phrases (PI03)",
  PI04: "This change adds a long base64 or hex blob to an agent instruction file, which an agent may decode and follow (PI04)",
  PI05: "This change adds agent instruction files inside a vendored directory, where an agent may read them as instructions (PI05)",
};

/** Why a file was not read, as one clause of the unscanned message, and what to do where the hint cannot say it. */
const UNREAD: Readonly<Record<UnreadCause, string>> = {
  binary:
    "the diff shows a file as binary (a `-diff` or `binary` attribute in `.gitattributes` does that to text, and so does UTF-16 text before or after the change; for a file this change converts to UTF-8, a line such as `docs/a.md diff` in `.gitattributes` shows the new text)",
  nul: "an added line holds a NUL character (UTF-16 text does)",
  "not-utf8": "a file does not start as UTF-8 text (UTF-16 text with a byte order mark does not)",
  lfs: "a file is a Git LFS pointer (a checkout with Git LFS puts other text in its place)",
  symlink:
    "a symbolic link leads to text the scan does not read as agent instructions (point it at a tracked agent instruction or Markdown file)",
  submodule: "a submodule holds the text, and the diff shows only its commit id",
  renamed:
    "a file is renamed from a path the scan does not read as instructions, and the diff does not show its unchanged lines (check out with `fetch-depth: 0`, or keep the old file in this change, so that the new one shows in full)",
  cut: "the text is too long to read in full",
  encoding:
    "a `working-tree-encoding` attribute makes a checkout write other bytes than the diff shows (limit its pattern to other files, such as `*.ps1`)",
};

/** Whether a cut file counts against the budget for instruction and Markdown files, where a cut fails the run. */
const isPriority = (path: string): boolean => injectionTextPriority({ path, oldPath: path });

/** The first locations as `` `path` line N `` (or `` `path` `` for a file-level finding), then ` and M more`. */
function locations(signals: readonly InjectionSignal[]): string {
  const named = signals
    .slice(0, MAX_LOCATIONS)
    .map((signal) => (signal.line === null ? codeSpan(signal.path) : `${codeSpan(signal.path)} line ${signal.line}`))
    .join(", ");
  const more = signals.length - MAX_LOCATIONS;
  return more > 0 ? `${named} and ${more} more` : named;
}

/**
 * The messages of the prompt-injection scan. One `INJECTION_<id>` message per signal id found, in id order: its level
 * is the highest severity among the findings of the id (error for block, warn, else info), and its text names up to 5
 * locations (path and line) and how many findings the cap left out, never any file text. Then one
 * `INJECTION_TEXT_TRUNCATED` message when some files were too large to scan in full: an error when one of them is an
 * agent instruction or Markdown file or a `.gitattributes` (`injectionTextPriority`), else a warning. Its text names up to 5 cut files
 * and which budget they count against (the one for instruction and Markdown files, the one for other files, or both).
 * Last, one `INJECTION_TEXT_UNSCANNED` message when an agent may read text the scan could not (`unscanned`, highest
 * severity first): its level is the first one's severity, which is the highest, and its text names up to 5 of the files
 * and each reason found.
 */
export function injectionMessages(
  signals: readonly InjectionSignal[],
  omitted: readonly OmittedInjection[],
  cut: readonly string[],
  unscanned: readonly UnscannedFile[],
): Message[] {
  const messages: Message[] = [];
  for (const id of INJECTION_SIGNAL_IDS) {
    const own = signals.filter((signal) => signal.id === id);
    if (own.length === 0) continue;
    const level = own.some((s) => s.severity === "block")
      ? "error"
      : own.some((s) => s.severity === "warn")
        ? "warn"
        : "info";
    const left = omitted.filter((entry) => entry.id === id).reduce((sum, entry) => sum + entry.count, 0);
    const notListed = left > 0 ? ` ${left} more ${left === 1 ? "finding is" : "findings are"} not listed.` : "";
    messages.push({ level, code: CODES[id], text: `${SENTENCES[id]}: ${locations(own)}.${notListed}` });
  }
  if (cut.length > 0) {
    const named = cut.slice(0, MAX_FILES).map(codeSpan).join(", ");
    const more = cut.length - MAX_FILES;
    // A cut the pull request can cause in an instruction or Markdown file fails closed (an error).
    const p = cut.some(isPriority);
    messages.push({
      level: p ? "error" : "warn",
      code: "INJECTION_TEXT_TRUNCATED",
      text: `This change is too large to scan in full for hidden instructions: the content scan reads the first ${MAX_ADDED_TEXT_LINES} added lines of a file and ${MAX_ADDED_TEXT_CHARS} characters of added text per budget, so a finding past them is not seen in ${named}${more > 0 ? ` and ${more} more` : ""}. The cut files count against ${p && !cut.every(isPriority) ? "both budgets" : `the budget for ${p ? "instruction and Markdown" : "other"} files`}.`,
    });
  }
  const [highest] = unscanned;
  if (highest !== undefined) {
    const named = unscanned
      .slice(0, MAX_FILES)
      .map((file) => codeSpan(file.path))
      .join(", ");
    const more = unscanned.length - MAX_FILES;
    messages.push({
      level: highest.severity === "block" ? "error" : highest.severity,
      code: "INJECTION_TEXT_UNSCANNED",
      text: `The scan for hidden instructions could not read all the text this change adds to ${named}${more > 0 ? ` and ${more} more` : ""}: ${UNREAD_CAUSES.filter(
        (cause) => unscanned.some((file) => file.causes.has(cause)),
      )
        .map((cause) => UNREAD[cause])
        .join("; ")}.`,
    });
  }
  return messages;
}
