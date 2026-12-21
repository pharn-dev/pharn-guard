import type { InjectionSignalId } from "../policy/types.js";
import {
  anyGlob,
  DEFAULT_EXEMPT_DIRS,
  DEFAULT_PI03_EXEMPT,
  instructionKindOf,
  isDefaultExemptPath,
  isInLoadAllRulesDir,
  isMarkdownPath,
  isUnscannedReportedPath,
  type Knowledge,
  LOCALE_PATHS,
  outsideAgentDirs,
  vendoredInstruction,
} from "./paths.js";

/**
 * Which signals read a file in a run, and which of them never read the text that a link or a rename brings to it. Paths
 * only: nothing is read.
 */

/** The path checks of a run for the agent files of one `Knowledge`. */
export interface KnownRules {
  known: Knowledge;
  exempt: (path: string) => boolean;
  /** Exempt by a directory or by an app policy, so not because of a test-file name alone. */
  exemptTree: (path: string) => boolean;
  pi03Exempt: (path: string) => boolean;
  locale: (path: string) => boolean;
}

/**
 * The effective path checks of a run: the default exemptions (`isDefaultExemptPath`, the same predicate the diff
 * reader uses) and an app policy's exempt globs, which apply to every path as written. `before` is what an earlier run
 * read.
 */
export interface PathRules extends KnownRules {
  before: KnownRules;
}

export function pathRules(extraExempt: readonly string[]): PathRules {
  const policyExempt = anyGlob(extraExempt);
  const rulesOf = (known: Knowledge): KnownRules => {
    const inExemptTree = outsideAgentDirs(DEFAULT_EXEMPT_DIRS, known);
    const pi03Only = outsideAgentDirs(DEFAULT_PI03_EXEMPT, known);
    const locale = outsideAgentDirs(LOCALE_PATHS, known);
    return {
      known,
      exempt: (path) => isDefaultExemptPath(path, known) || policyExempt(path),
      exemptTree: (path) => inExemptTree(path) || policyExempt(path),
      pi03Exempt: (path) => pi03Only(path) || locale(path),
      locale,
    };
  };
  return { ...rulesOf("now"), before: rulesOf("before") };
}

/**
 * The rules that say whether an earlier run read the older text a link or a rename brings to `to`. A path an earlier run
 * guarded is judged as that run judged it. One that only the scan's own list guards is judged by today's rules, so a
 * move inside a directory of the list brings nothing new.
 */
function earlierRules(to: string, rules: PathRules): KnownRules {
  return isInScope(to, rules.before) ? rules.before : rules;
}

/** Every signal that reads text. PI05 is not one: it reads the path only. */
export const TEXT_SIGNALS: readonly InjectionSignalId[] = ["PI01", "PI02", "PI03", "PI04"];

/** The signals that read the added text of a file at `path`. */
export function textSignalsOf(path: string, rules: KnownRules): InjectionSignalId[] {
  const ids: InjectionSignalId[] = ["PI01"];
  if (isMarkdownPath(path, rules.known)) ids.push("PI02");
  if (!rules.pi03Exempt(path)) ids.push("PI03");
  if (instructionKindOf(path, rules.known) !== null) ids.push("PI04");
  return ids;
}

/** Whether the run says so when the scan cannot read the file: an agent instruction or Markdown file, not exempt. */
export function isInScope(path: string, rules: KnownRules): boolean {
  return isUnscannedReportedPath(path, rules.known) && !rules.exempt(path);
}

/**
 * The signals that read a file at `to` but never read it at `from`: all of `to`'s when `from` is out of scope (nothing
 * said so if its text was hidden), and otherwise those the path rules left out there (`earlierRules`). PI04 (a long encoded run, a
 * warning) is not counted between two files in scope, so a page that becomes an instruction file passes.
 *
 * With `onDemand` (a script or data file an agent opens only when scanned text names it) only the two signals that read
 * a file of any kind count, PI01 and PI03: they read it at `from` too, unless it is under an exempt directory. A test-file
 * name does not count, because skills ship tests.
 */
export function missingSignals(from: string, to: string, rules: PathRules, onDemand = false): InjectionSignalId[] {
  const wanted = textSignalsOf(to, rules).filter((id) => !onDemand || id === "PI01" || id === "PI03");
  const earlier = earlierRules(to, rules);
  if (onDemand ? earlier.exemptTree(from) : !isInScope(from, earlier)) return wanted;
  const read = textSignalsOf(from, earlier);
  // PI01 accepts some characters in a locale file only.
  const looser = earlier.locale(from) && !rules.locale(to);
  return wanted.filter((id) => (id === "PI01" ? looser : id !== "PI04" && !read.includes(id)));
}

/** File names that make a directory an agent's: one of them below it is an agent instruction file. */
const DIRECTORY_PROBES: readonly string[] = [
  "x",
  "rules/x",
  "rules/x.rules",
  "steering/x",
  "agents/x",
  "agents/x.toml",
  "commands/x",
  "droids/x",
  "guidelines/x",
  "skills/x",
  "x.md",
  "x.toml",
  "x.rules",
  "x.instructions.md",
  "instructions/x.instructions.md",
  "guidelines.md",
  "copilot-instructions.md",
];

/**
 * Whether a directory at `path` would hold agent instruction files because of its own name: `.claude`, `.claude/rules`,
 * `.roo/rules-code`, `.github`, `.cursor/commands`, in any letter case. A directory that could only hold an `AGENTS.md` (any can) is not one.
 */
export function isAgentDirectory(path: string): boolean {
  return DIRECTORY_PROBES.some((probe) => {
    const file = `${path}/${probe}`;
    return instructionKindOf(file) !== null || isInLoadAllRulesDir(file) || vendoredInstruction(file) !== null;
  });
}

/**
 * Whether `path` is inside an agent directory under a name no message gives a regular file there: an image, or a README
 * without an extension. Such a file may be moved or linked freely; a directory of that name is an agent's all the same.
 */
export function isUnnamedAgentFile(path: string, rules: PathRules): boolean {
  return !isInScope(path, rules) && isInScope(`${path.slice(0, path.lastIndexOf("/") + 1)}x`, rules);
}

/**
 * The signals that would read what stands at `path`, a file or a directory: none when it is no agent's. Where only the
 * scan's own list knows the path, it counts as a directory first, as it did before.
 */
export function signalsAt(path: string, rules: PathRules): readonly InjectionSignalId[] {
  if (!isInScope(path, rules.before) && isAgentDirectory(path)) return TEXT_SIGNALS;
  return isInScope(path, rules) ? textSignalsOf(path, rules) : [];
}
