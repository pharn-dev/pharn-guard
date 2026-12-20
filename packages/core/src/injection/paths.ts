import { compileGlob } from "../glob.js";
import { INSTRUCTION_KINDS } from "../setup/instructions.js";
import { type AgentSetupKind, classifySetupPath, isPlaceholderName, SETUP_RULES } from "../setup/scan.js";

/**
 * Where each prompt-injection signal applies, by path only. Every check is a string or glob operation on the
 * repo-relative path: nothing is read.
 */

/**
 * The directory exemptions: test fixtures and test data. An instruction file under one is exempt too, unless the
 * directory is itself inside an agent directory (`.claude/rules/testdata/`), whose files an agent loads at any depth
 * (`outsideAgentDirs`).
 */
export const DEFAULT_EXEMPT_DIRS: readonly string[] = ["fixtures/**", "**/__fixtures__/**", "**/testdata/**"];

/**
 * The name exemptions: test files. They never apply to a file an agent loads (`isAgentLoaded`), so
 * `.cursor/rules/a.test.mdc` and `.claude/commands/x.spec.md` are scanned.
 */
export const DEFAULT_EXEMPT_NAMES: readonly string[] = ["**/*.test.*", "**/*.spec.*"];

/** Paths PI03 also leaves out by default: test directories, but not one inside an agent directory. */
export const DEFAULT_PI03_EXEMPT: readonly string[] = ["**/test/**"];

/**
 * Locale files: PI03 leaves them out, and PI01 accepts the directional marks (U+200E, U+200F, U+061C) and the soft
 * hyphen in them. Not inside an agent directory.
 */
export const LOCALE_PATHS: readonly string[] = [
  "**/locales/**",
  "**/messages/**",
  "**/i18n/**",
  "**/lang/**",
  "**/*.po",
  "**/*.arb",
];

/** The directory names of vendored code; PI05 flags an instruction file added under one of them. */
export const VENDORED_DIRS: readonly string[] = [
  "node_modules",
  "vendor",
  "third_party",
  ".venv",
  "dist",
  "bower_components",
];

/**
 * The agent setup kinds whose files an agent reads as instructions: the Markdown instruction kinds, skills, agents,
 * commands and prompts, and the Claude Code settings files. PI04 reads their added lines and PI05 flags them under a
 * vendored directory.
 */
export const INJECTION_INSTRUCTION_KINDS: readonly AgentSetupKind[] = [
  ...INSTRUCTION_KINDS,
  "claude-skill",
  "claude-agent",
  "claude-command",
  "copilot-agents",
  "copilot-prompts",
  "claude-settings",
  "claude-settings-local",
];

const INSTRUCTION_KIND_SET: ReadonlySet<AgentSetupKind> = new Set(INJECTION_INSTRUCTION_KINDS);

/** A predicate that is true when any of the globs matches the path. */
export function anyGlob(patterns: readonly string[]): (path: string) => boolean {
  const matchers = patterns.map(compileGlob);
  return (path) => matchers.some((matches) => matches(path));
}

/**
 * The inventory's rules for a directory whose files an agent reads as instructions: the directory rules, skills
 * included, and `.github/instructions/`, where only the `*.instructions.md` files count.
 */
const AGENT_DIR_RULES = SETUP_RULES.filter(
  (rule) =>
    INSTRUCTION_KIND_SET.has(rule.kind) && (rule.directory === true || rule.kind === "copilot-instructions-scoped"),
);

/**
 * The kind of the agent directory that starts at segment `at` and holds the file, or null. An agent directory is one or
 * two segments long, so each rule is asked about those and a stand-in for the rest: a walk over a path stays linear.
 * Asking at every segment finds a directory the inventory knows only at the repository root in a package or in vendored
 * code too, where a tool opened on that directory loads it, and one inside another (`.claude/rules/.claude/hooks/x.md`
 * is a hook to the inventory, and Claude Code loads it as a rule).
 */
function agentDirAt(segments: readonly string[], at: number): AgentSetupKind | null {
  const last = segments.length - 1;
  if (at >= last) return null;
  const below = at + 1 < last ? `${segments[at + 1]}/` : "";
  const file = (segments[last] as string).endsWith(".instructions.md") ? "x.instructions.md" : "x";
  const inside = `${segments[at]}/${below}${file}`;
  return AGENT_DIR_RULES.find((rule) => rule.matches(inside))?.kind ?? null;
}

/** Whether the file is the `SKILL.md` of a skill of the skill directory at `at`: the one file loaded by itself there. */
function isSkillFile(segments: readonly string[], at: number): boolean {
  return segments.length === at + 4 && segments[at + 3] === "SKILL.md";
}

/**
 * A predicate that is true when any of the globs matches the path, read only down to the outermost agent directory that
 * holds the file: `testdata/` and `test/` mean nothing inside `.claude/rules/`, whose files are loaded at any depth. The
 * files of a skill are loaded only when `SKILL.md` names them, so there only `SKILL.md` itself counts as held.
 */
export function outsideAgentDirs(patterns: readonly string[]): (path: string) => boolean {
  const matches = anyGlob(patterns);
  return (path) => {
    const segments = usualSpelling(path).split("/");
    const at = segments.findIndex((_, i) => {
      const kind = agentDirAt(segments, i);
      return kind !== null && (kind !== "claude-skill" || isSkillFile(segments, i));
    });
    if (at === -1) return matches(path);
    const above = path.split("/").slice(0, at + 1);
    return matches(above.join("/"));
  };
}

const isExemptDir = outsideAgentDirs(DEFAULT_EXEMPT_DIRS);
const isExemptName = anyGlob(DEFAULT_EXEMPT_NAMES);

/**
 * Whether a path is left out of every signal by default: under a fixture or test data directory, or named like a test
 * file, and in both cases not a file an agent loads. The diff reader (`keepInjectionText`) and the scan loop both use it.
 */
export function isDefaultExemptPath(path: string): boolean {
  return isExemptDir(path) || (isExemptName(path) && !isAgentLoaded(path));
}

/**
 * Whether an agent loads the file as instructions, whatever it is called: an agent instruction file
 * (`instructionKindOf` not null) or a file of a rules directory that is loaded whole.
 */
function isAgentLoaded(path: string): boolean {
  return instructionKindOf(path) !== null || isInLoadAllRulesDir(path);
}

/** The instruction kind of a path spelled exactly as the inventory knows it, or null. */
function exactInstructionKindOf(path: string): AgentSetupKind | null {
  const kind = classifySetupPath(path);
  return kind !== null && INSTRUCTION_KIND_SET.has(kind) ? kind : null;
}

/**
 * The instruction kind of a path, or null: the inventory's classification, limited to the instruction kinds, then the
 * agent directory that holds the file (`heldKindAt`). Letter case does not count, because macOS and Windows open
 * `.CursorRules` as `.cursorrules`. The path as written goes first: under a `Node_Modules/` the usual spelling alone
 * would lose the kind.
 */
export function instructionKindOf(path: string): AgentSetupKind | null {
  const usual = usualSpelling(path);
  const kind = exactInstructionKindOf(path) ?? exactInstructionKindOf(usual);
  if (kind !== null) return kind;
  const file = agentFileOf(path, usual.split("/"));
  for (let at = 0; at < file.segments.length; at++) {
    const held = heldKindAt(file, at);
    if (held !== null) return held;
  }
  return null;
}

/** A path split for a walk, with what does not depend on the place in it. */
interface AgentFile {
  segments: readonly string[];
  /** Whether a tool reads the file whatever its name: Markdown, or in a directory that is loaded whole. */
  readable: boolean;
  /** Whether the inventory takes the name for a placeholder: a README or a dot-file. */
  placeholder: boolean;
  /** The index of the last `node_modules` segment, or -1. */
  lastNodeModules: number;
}

/** `segments` is the path in the spelling the walk compares. */
function agentFileOf(path: string, segments: readonly string[]): AgentFile {
  const written = path.split("/");
  return {
    segments,
    readable: MARKDOWN_EXTENSIONS.has(extensionOf(path)) || isInLoadAllRulesDir(path),
    placeholder: isPlaceholderName(written[written.length - 1] as string),
    lastNodeModules: written.lastIndexOf("node_modules"),
  };
}

/**
 * The kind the agent directory at segment `at` gives the file, or null. The inventory gives none to a placeholder and to
 * a file below a `node_modules`; the tools load such a file all the same when it is Markdown, and every file of a
 * directory they load whole. In a skill directory only `SKILL.md` is loaded by itself.
 */
function heldKindAt(file: AgentFile, at: number): AgentSetupKind | null {
  const kind = agentDirAt(file.segments, at);
  if (kind === null) return null;
  if (!file.placeholder && file.lastNodeModules < at) return kind;
  return (kind === "claude-skill" ? isSkillFile(file.segments, at) : file.readable) ? kind : null;
}

/**
 * The innermost vendored directory above an agent instruction file and the file's kind, or null. Each segment below a
 * vendored directory is tried as the start of an agent file's path, so `node_modules/pkg/CLAUDE.md` and
 * `vendor/x/.cursor/rules/a.mdc` count as `claude-md` and `cursor-rules`. A vendored name inside an agent directory is
 * only a folder of it (`vendor/x/.cursor/rules/dist/a.mdc`). One pass: a file outside an agent directory is known by its
 * name and at most its parent directory.
 */
function findVendored(path: string, segments: readonly string[]): { dir: string; kind: AgentSetupKind } | null {
  const file = agentFileOf(path, segments);
  const last = segments.length - 1;
  let dir: string | null = null;
  for (let at = 0; at <= last; at++) {
    const segment = segments[at] as string;
    if (at < last && VENDORED_DIRS.includes(segment)) {
      dir = segment;
      continue;
    }
    if (dir === null) continue;
    const kind = heldKindAt(file, at) ?? (at >= last - 1 ? exactInstructionKindOf(segments.slice(at).join("/")) : null);
    if (kind !== null) return { dir, kind };
  }
  return null;
}

/**
 * The vendored directory and instruction kind of a path that is an instruction file inside vendored code, or null, in
 * any letter case (the directory is given as `VENDORED_DIRS` spells it).
 */
export function vendoredInstruction(path: string): { dir: string; kind: AgentSetupKind } | null {
  return findVendored(path, usualSpelling(path).split("/"));
}

/**
 * Whether a rename makes the file at `path`, a vendored instruction file, one. Not when the old path already was one,
 * except where nothing reported it, on an exempt path, and where only the new path is spelled exactly: Linux does not
 * open the old one. The agent file's own spelling is compared apart from the vendored directory's, because either can
 * become exact while the other stays in another letter case.
 */
export function isRenamedIntoVendored(oldPath: string, path: string): boolean {
  if (vendoredInstruction(oldPath) === null || isDefaultExemptPath(oldPath)) return true;
  const becomesExact = (spell: (segment: string) => string): boolean => {
    const isExact = (p: string): boolean => findVendored(p, p.split("/").map(spell)) !== null;
    return !isExact(oldPath) && isExact(path);
  };
  return becomesExact((segment) => segment) || becomesExact(usualVendoredName);
}

/** A vendored directory's name in the usual spelling; any other segment as written. */
function usualVendoredName(segment: string): string {
  const folded = foldCase(segment);
  return VENDORED_DIRS.includes(folded) ? folded : segment;
}

/**
 * The lower-case extension of the basename (without the dot), or "" for none or a dot-file. A file called only `.md`
 * has one: a tool that loads every `*.md` file of a directory loads it.
 */
function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  const extension = base.slice(dot + 1).toLowerCase();
  return dot > 0 || (dot === 0 && MARKDOWN_EXTENSIONS.has(extension)) ? extension : "";
}

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(["md", "mdx", "markdown", "mdc", "mdown", "mkd"]);
const PROSE_EXTENSIONS: ReadonlySet<string> = new Set(["txt", "rst", "adoc", "asciidoc", "org", "text"]);

/** The Markdown extensions whose files count against the scan's priority budget of added text. */
const PRIORITY_MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(["md", "mdx", "markdown", "mdc"]);

/**
 * Whether the scan keeps the file's added text against the priority budget (`MAX_PRIORITY_ADDED_TEXT_CHARS`) rather
 * than the budget for every other file: an agent instruction file (`instructionKindOf` not null) or a Markdown file
 * (`.md`, `.mdx`, `.markdown` or `.mdc`, in any case), by path only. A cut in such a file is an error.
 */
export function isPriorityInjectionPath(path: string): boolean {
  return PRIORITY_MARKDOWN_EXTENSIONS.has(extensionOf(path)) || instructionKindOf(path) !== null;
}

/** Whether PI02 reads the file as Markdown: a Markdown extension, or an instruction file of any extension. */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(extensionOf(path)) || instructionKindOf(path) !== null;
}

/**
 * Extensions of files that hold no text an agent reads as instructions: images (SVG is text), fonts, audio and video,
 * archives and office documents. A skill directory may ship them, and every file under one is of an instruction kind.
 */
const NON_TEXT_EXTENSIONS: ReadonlySet<string> = new Set(
  (
    "png jpg jpeg gif webp avif bmp ico tif tiff heic woff woff2 ttf otf eot mp3 m4a wav ogg flac mp4 m4v mov webm " +
    "zip gz tgz bz2 xz zst 7z tar jar pdf docx xlsx pptx"
  ).split(" "),
);

/** The path in one letter case. Upper case first: U+017F (long s) becomes `s`, which `toLowerCase` alone leaves. */
function foldCase(path: string): string {
  return path.toUpperCase().toLowerCase();
}

/** The agent file names the scan knows that are not all lower case, by their lower-case form. */
const MIXED_CASE_NAMES: ReadonlyMap<string, string> = new Map(
  ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "GEMINI.md", "CONVENTIONS.md", "SKILL.md"].map((name) => [
    foldCase(name),
    name,
  ]),
);

/** The path as the inventory's rules spell it: in lower case, except a file name such as `AGENTS.md`. */
function usualSpelling(path: string): string {
  const folded = foldCase(path);
  const name = folded.lastIndexOf("/") + 1;
  return folded.slice(0, name) + (MIXED_CASE_NAMES.get(folded.slice(name)) ?? folded.slice(name));
}

/**
 * Whether the file is in a rules directory that Roo Code or Cline loads whatever the file's name or extension:
 * `.roo/rules/`, `.roo/rules-<mode>/` or `.clinerules/`, at any depth and in any letter case. Not a `.DS_Store`, which
 * both leave out, nor a file under `.clinerules/skills/`, which Cline reads as skills, so it may ship images. Those two
 * names are compared exactly, as both tools do: they load `.clinerules/Skills/x.png` and `.roo/rules/.ds_store`.
 */
function isInLoadAllRulesDir(path: string): boolean {
  const segments = path.split("/");
  const last = segments.length - 1;
  if (segments[last] === ".DS_Store") return false;
  return segments.some((segment, i) => {
    const folder = foldCase(segment);
    const next = segments[i + 1] ?? "";
    if (folder === ".clinerules") return i < last && next !== "skills";
    if (folder !== ".roo" || i + 1 >= last) return false;
    const rules = foldCase(next);
    return rules === "rules" || rules.startsWith("rules-");
  });
}

/**
 * Whether the run must say so when the scan could not read the text a change adds to the file (the diff shows it as
 * binary, prints NUL characters or shows a Git LFS pointer). True for every file of a rules directory that Roo Code or
 * Cline loads whole (`isInLoadAllRulesDir`). Elsewhere never for a file whose extension names a non-text format, and
 * otherwise for a Markdown file (every extension PI02 reads), an agent instruction file, or one inside a vendored
 * directory, whose kind the root classification does not see. Letter case does not count.
 */
export function isUnscannedReportedPath(path: string): boolean {
  if (isInLoadAllRulesDir(path)) return true;
  if (NON_TEXT_EXTENSIONS.has(extensionOf(path))) return false;
  return isMarkdownPath(path) || vendoredInstruction(path) !== null;
}

/** Whether a line-start phrase (PH22) counts in the file: Markdown, plain text and other prose, or no extension. */
export function isProsePath(path: string): boolean {
  const extension = extensionOf(path);
  return extension === "" || PROSE_EXTENSIONS.has(extension) || isMarkdownPath(path);
}

/** Whether the file name has a Markdown extension, in any letter case. */
export function hasMarkdownExtension(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(extensionOf(path));
}

export { foldCase, isAgentLoaded, isInLoadAllRulesDir, MARKDOWN_EXTENSIONS };
