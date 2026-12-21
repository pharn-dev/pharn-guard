import type { DiffFile } from "../diff/unified.js";
import { isPolicySettingsPath, settingsUnitAnchor } from "../policy/settings/paths.js";
import type { Message, MessageCode } from "../report.js";
import type { AgentConfigSources } from "../secrets/scan.js";
import { byCodeUnit, replaceUnsafeChars } from "../text.js";
import { instructionScope, isInstructionFile } from "./instructions.js";
import type { AgentSetupFile, AgentSetupInventory } from "./scan.js";
import { type HookReference, scanHookCommands } from "./staleHooks.js";
import { type PackageScripts, parseMakeTargets, parsePackageScripts } from "./staleManifests.js";
import {
  type InstructionReference,
  isSafePathToken,
  isSafeScriptName,
  isSafeTargetName,
  scanInstructionTokens,
} from "./staleScan.js";

/**
 * Stale instructions (Horizon 2 item H3): agent instruction files that name a command, a path or a file the repository
 * does not have. SI01 a package-manager script or make target that does not exist, SI02 a path in an inline code span
 * that is not tracked, SI03 a file the instructions tell the agent to read (a Markdown link or an `@path` import) that
 * is not tracked. SI04 (an old instruction file that names a file the change edits) is not emitted since CORE-144
 * (decision Q6): it needed git history, so it was silent on a shallow checkout. The command hooks of the agent settings
 * files (`.claude/settings.json` and `.claude/settings.local.json`, root or nested; CORE-627) are read too: SI01 for a
 * hook that runs a missing script or target, SI02 for a hook that runs or passes a repository file that is not tracked,
 * at the line of the `command` string (or of the `args` element) in the settings file. Diff-aware: a finding is kept
 * only when the change touches the instruction or settings file itself, or removes the path, file, script or target it
 * names; without a diff nothing runs. Pure; never throws.
 */

export type StaleId = "SI01" | "SI02" | "SI03";
export type StaleKind = "command" | "path" | "file";

/** One stale-instruction finding as the report carries it. `token` is present only when it passes the allow-list. */
export interface StaleFinding {
  id: StaleId;
  path: string;
  line: number;
  kind: StaleKind;
  token?: string;
}

/**
 * What the CLI and the Action gather for the stale-instruction signals. `instructions` is the text of the instruction
 * files at HEAD (`readAgentConfigSources`). `settings` is the text of the agent settings files at HEAD
 * (`staleSettingsPaths`), whose command hooks are read; absent when none is tracked or when the change cannot make a
 * hook stale (it touches no settings file or root manifest and deletes or renames no file). `packageJson` and
 * `makefile` hold the root file's text at HEAD (null when it is not tracked) and, when the change touches it, at the
 * merge base (null when it did not exist there); absent means not read, so no command is checked.
 */
export interface StaleInstructionSources {
  instructions: AgentConfigSources;
  settings?: AgentConfigSources;
  packageJson?: { head: string | null; base?: string | null };
  makefile?: { head: string | null; base?: string | null };
}

/** The most instruction files read, in code-unit order of path. */
export const MAX_INSTRUCTION_FILES = 50;
/** The most agent settings files read for their hook commands, in code-unit order of path. */
export const MAX_SETTINGS_FILES = 50;
/** The most findings of one id kept for one instruction file. */
export const MAX_STALE_PER_FILE = 20;
/** The most findings the report carries. */
export const MAX_STALE_FINDINGS = 100;

/** The instruction files the stale-instruction signals read: the inventory's instruction kinds, sorted, at most 50. */
export function staleInstructionFiles(inventory: AgentSetupInventory): AgentSetupFile[] {
  return inventory.files
    .filter(isInstructionFile)
    .sort((a, b) => byCodeUnit(a.path, b.path))
    .slice(0, MAX_INSTRUCTION_FILES);
}

/** The paths of `staleInstructionFiles`. */
export function staleInstructionPaths(inventory: AgentSetupInventory): string[] {
  return staleInstructionFiles(inventory).map((file) => file.path);
}

const CODEX_HOOKS_PATH = /^(?:.*\/)?\.codex\/hooks\.json$/;

/** `.codex/hooks.json`, at the root or nested. Kept separate from `isPolicySettingsPath` so policy rules stay unchanged. */
const isCodexHooksPath = (path: string): boolean => CODEX_HOOKS_PATH.test(path);

/** An agent settings or hook file whose command hooks SI01 and SI02 read. */
const isStaleHookPath = (path: string): boolean => isPolicySettingsPath(path) || isCodexHooksPath(path);

/** The project directory prefix of a settings or Codex hooks file: `""` at the root, `pkg/a/` when nested. */
function hookAnchor(path: string): string {
  if (isCodexHooksPath(path)) {
    const at = path.lastIndexOf(".codex/hooks.json");
    return at === -1 ? "" : path.slice(0, at);
  }
  return settingsUnitAnchor(path);
}

/**
 * The agent settings and hook files whose command hooks the stale signals read: the tracked `.claude/settings.json`,
 * `.claude/settings.local.json` and `.codex/hooks.json` files at the root or nested, distinct, sorted, at most 50.
 */
export function staleSettingsPaths(repoFiles: readonly string[]): string[] {
  return [...new Set(repoFiles.filter(isStaleHookPath))].sort(byCodeUnit).slice(0, MAX_SETTINGS_FILES);
}

/** A path with its `.` and `..` segments resolved, or null when it leaves the repository root. */
function normalize(path: string): string | null {
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(segment);
    }
  }
  return out.length === 0 ? null : out.join("/");
}

/** The tracked files, every directory that holds one, and every `/`-boundary suffix of both. */
interface RepoIndex {
  files: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
  suffixes: ReadonlySet<string>;
}

function indexRepo(repoFiles: readonly string[]): RepoIndex {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const suffixes = new Set<string>();
  for (const path of repoFiles) {
    files.add(path);
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      suffixes.add(path.slice(i + 1));
      const dir = path.slice(0, i);
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      for (let j = dir.indexOf("/"); j !== -1; j = dir.indexOf("/", j + 1)) suffixes.add(dir.slice(j + 1));
    }
  }
  return { files, dirs, suffixes };
}

/** What the change touches and removes, from the parsed diff. */
interface DiffFacts {
  /** New paths of added, modified and renamed files. */
  touched: ReadonlySet<string>;
  /** Paths the change deletes or renames away, and the directories it empties. */
  removed: ReadonlySet<string>;
  /** Every `/`-boundary suffix of `removed`, and each path itself. */
  removedSuffixes: ReadonlySet<string>;
}

function diffFacts(diff: readonly DiffFile[], index: RepoIndex): DiffFacts {
  const touched = new Set<string>();
  const removed = new Set<string>();
  for (const file of diff) {
    if (file.status !== "deleted") touched.add(file.path);
    const gone = file.status === "deleted" ? file.path : file.status === "renamed" ? file.oldPath : null;
    if (gone === null || index.files.has(gone)) continue;
    removed.add(gone);
    // A directory the change empties is removed too.
    for (let i = gone.indexOf("/"); i !== -1; i = gone.indexOf("/", i + 1)) {
      const dir = gone.slice(0, i);
      if (!index.dirs.has(dir)) removed.add(dir);
    }
  }
  const removedSuffixes = new Set<string>();
  for (const path of removed) {
    removedSuffixes.add(path);
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) removedSuffixes.add(path.slice(i + 1));
  }
  return { touched, removed, removedSuffixes };
}

/** The repository paths a reference may mean: from its file's directory for `./` and `../`, else the root and that directory. */
function candidatesOf(reference: InstructionReference, dir: string): string[] {
  if (reference.relative) {
    const resolved = normalize(dir + reference.token);
    return resolved === null ? [] : [resolved];
  }
  const out: string[] = [];
  const atRoot = normalize(reference.token);
  if (atRoot !== null) out.push(atRoot);
  if (dir !== "") {
    const inDir = normalize(dir + reference.token);
    if (inDir !== null && inDir !== atRoot) out.push(inDir);
  }
  return out;
}

/** Whether a reference names a tracked file or directory: exactly, or (without `./`) as a path suffix of one. */
function exists(reference: InstructionReference, candidates: readonly string[], index: RepoIndex): boolean {
  if (candidates.some((path) => index.files.has(path) || index.dirs.has(path))) return true;
  return !reference.relative && index.suffixes.has(reference.token);
}

/** Whether the change removes what a reference names. */
function removedByChange(reference: InstructionReference, candidates: readonly string[], facts: DiffFacts): boolean {
  if (candidates.some((path) => facts.removed.has(path))) return true;
  return !reference.relative && facts.removedSuffixes.has(reference.token);
}

/**
 * Whether a path runs through a directory starting with `.` that is not tracked (`pharn/.run/state.json`: usually
 * ignored on purpose). Its last segment is a directory only for a token without a known extension.
 */
function throughUntrackedDotDir(path: string, extensionless: boolean, index: RepoIndex): boolean {
  const segments = path.split("/");
  const dirCount = extensionless ? segments.length : segments.length - 1;
  let prefix = "";
  for (let i = 0; i < dirCount; i++) {
    const segment = segments[i] as string;
    prefix = prefix === "" ? segment : `${prefix}/${segment}`;
    if (segment.startsWith(".") && !index.dirs.has(prefix)) return true;
  }
  return false;
}

/**
 * Whether a token that is not removed by the change is read as a path at all. An extensionless inline-code token
 * (`packages/core`, but also `next/link` or `owner/repo`) counts only when its first segment is a tracked entry at the
 * root or in the file's directory and not a dependency name. Any token is left alone when, in every place it may mean,
 * it runs through a directory starting with `.` that is not tracked there (`pharn/.run/state.json`: usually ignored on
 * purpose), or when its name holds `.local` (`.claude/settings.local.json`: local by convention).
 */
function pathShaped(
  reference: InstructionReference,
  candidates: readonly string[],
  dir: string,
  index: RepoIndex,
  dependencies: ReadonlySet<string>,
): boolean {
  const name = reference.token.slice(reference.token.lastIndexOf("/") + 1);
  if (name.includes(".local")) return false;
  if (candidates.every((path) => throughUntrackedDotDir(path, reference.extensionless, index))) return false;
  if (reference.kind !== "path" || !reference.extensionless || reference.relative) return true;
  const first = reference.token.split("/")[0] as string;
  if (dependencies.has(first)) return false;
  return index.dirs.has(first) || index.files.has(first) || (dir !== "" && index.dirs.has(dir + first));
}

/** The text of a source file, by path; files the sources dropped or never held are absent. */
function textsOf(sources: AgentConfigSources): Map<string, string> {
  const texts = new Map<string, string>();
  if ("unavailable" in sources) return texts;
  for (const file of sources.files) texts.set(file.path, file.text);
  return texts;
}

/** A manifest side parsed: the scripts (or targets) it defines, or null when it is absent or cannot be read. */
function scriptsAt(text: string | null | undefined): PackageScripts | null {
  return typeof text === "string" ? parsePackageScripts(text) : null;
}
function targetsAt(text: string | null | undefined): ReadonlySet<string> | null {
  return typeof text === "string" ? parseMakeTargets(text) : null;
}

const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1);

/**
 * The token a path finding carries: the repository path a `./` or `../` token resolves to, else the token as written;
 * only when every character is allowed.
 */
function referenceToken(reference: InstructionReference, candidates: readonly string[]): string | undefined {
  const token = reference.relative ? candidates[0] : reference.token;
  return token !== undefined && isSafePathToken(token) ? token : undefined;
}

/** The token a finding carries: the command in canonical form or the path, only when every character is allowed. */
function commandToken(manager: string, name: string): string | undefined {
  if (manager === "make") return isSafeTargetName(name) ? `make ${name}` : undefined;
  return isSafeScriptName(name) ? `${manager} run ${name}` : undefined;
}

/**
 * The repository paths a hook reference may mean: from the settings file's project directory (the directory that holds
 * its `.claude/`), then from the root when that differs. Empty when the path leaves the root. A hook token is already
 * normalized (`scanHookCommands` resolves its `.` and `..`), so with a normalized anchor the paths are put together
 * without splitting them again: the same paths, without one split and join per hook word.
 */
function hookCandidates(reference: HookReference, anchor: string, anchorNormalized: boolean): string[] {
  if (anchorNormalized) return anchor === "" ? [reference.token] : [anchor + reference.token, reference.token];
  const out: string[] = [];
  const inProject = normalize(anchor + reference.token);
  if (inProject !== null) out.push(inProject);
  const atRoot = normalize(reference.token);
  if (atRoot !== null && atRoot !== inProject) out.push(atRoot);
  return out;
}

/**
 * The findings of one file and id that `capStale` can keep: the 20 smallest by line and token, de-duplicated, and how
 * many distinct findings there were. Every finding is offered here before it reaches `capStale`, so a settings file at
 * the read caps (500 hooks of 64 words, 50 files) makes at most 20 finding objects per id instead of one per hook word,
 * and `capStale` sorts at most 20 per file and id; the findings kept and the omitted counts are the same (CORE-627).
 */
interface FileIdFindings {
  kept: StaleFinding[];
  /** The tokens seen at each line (`""` for a finding without a token): the de-duplication key of `capStale`. */
  seen: Map<number, Set<string>>;
  distinct: number;
}
type PendingFindings = Map<string, Map<StaleId, FileIdFindings>>;

/** `capStale`'s order within one file and id: line, then token. */
const withinFileOrder = (line: number, token: string, finding: StaleFinding): number =>
  line - finding.line || byCodeUnit(token, finding.token ?? "");

/** Offer one finding: counted once per line and token, and kept only while it is among the 20 smallest of its file and id. */
function offerFinding(
  pending: PendingFindings,
  id: StaleId,
  path: string,
  line: number,
  kind: StaleKind,
  token: string | undefined,
): void {
  let byId = pending.get(path);
  if (byId === undefined) {
    byId = new Map();
    pending.set(path, byId);
  }
  let entry = byId.get(id);
  if (entry === undefined) {
    entry = { kept: [], seen: new Map(), distinct: 0 };
    byId.set(id, entry);
  }
  const key = token ?? "";
  let tokens = entry.seen.get(line);
  if (tokens === undefined) {
    tokens = new Set();
    entry.seen.set(line, tokens);
  }
  if (tokens.has(key)) return;
  tokens.add(key);
  entry.distinct++;
  const { kept } = entry;
  if (kept.length >= MAX_STALE_PER_FILE) {
    if (withinFileOrder(line, key, kept[kept.length - 1] as StaleFinding) > 0) return;
    kept.pop();
  }
  let at = kept.length;
  while (at > 0 && withinFileOrder(line, key, kept[at - 1] as StaleFinding) < 0) at--;
  kept.splice(at, 0, { id, path, line, kind, ...(token === undefined ? {} : { token }) });
}

/** Move a file's kept findings to `found` and count the rest of its distinct findings as omitted. */
function settleFindings(
  pending: PendingFindings,
  path: string,
  found: StaleFinding[],
  omitted: Partial<Record<StaleId, number>>,
): void {
  const byId = pending.get(path);
  if (byId === undefined) return;
  pending.delete(path);
  for (const [id, entry] of byId) {
    for (const finding of entry.kept) found.push(finding);
    const left = entry.distinct - entry.kept.length;
    if (left > 0) omitted[id] = (omitted[id] ?? 0) + left;
  }
}

/**
 * The stale-instruction findings of a change: sorted by path, line, id and token, de-duplicated, at most 20 per file
 * and id and 100 in all. `omitted` counts the findings the caps left out, per id.
 */
export function detectStaleInstructions(input: {
  sources: StaleInstructionSources;
  diff: readonly DiffFile[];
  repoFiles: readonly string[];
  agentSetup: AgentSetupInventory;
}): { findings: StaleFinding[]; omitted: Partial<Record<StaleId, number>> } {
  const { sources, diff } = input;
  const texts = textsOf(sources.instructions);
  const settingsTexts = sources.settings === undefined ? new Map<string, string>() : textsOf(sources.settings);
  if (texts.size === 0 && settingsTexts.size === 0) return { findings: [], omitted: {} };
  const index = indexRepo(input.repoFiles);
  const facts = diffFacts(diff, index);

  const headScripts = scriptsAt(sources.packageJson?.head);
  const baseScripts = scriptsAt(sources.packageJson?.base);
  const headTargets = targetsAt(sources.makefile?.head);
  const baseTargets = targetsAt(sources.makefile?.base);
  const dependencies: ReadonlySet<string> = headScripts?.binaries ?? new Set();

  const found: StaleFinding[] = [];
  const pending: PendingFindings = new Map();
  /** Distinct findings past a file's 20 per id, left out before `capStale`. */
  const omittedEarly: Partial<Record<StaleId, number>> = {};
  /** SI01 for a command `path` names: its script or target is missing, and the change touches the file or removes it. */
  const commandFinding = (command: { manager: string; name: string; line: number }, path: string, touched: boolean) => {
    let stale: boolean;
    let removed: boolean;
    if (command.manager === "make") {
      if (headTargets === null) return;
      stale = !headTargets.has(command.name);
      removed = baseTargets?.has(command.name) === true;
    } else {
      if (headScripts === null) return;
      // `npm run x` runs a script only; pnpm, yarn and bun also run a dependency's binary of that name.
      stale =
        !headScripts.scripts.has(command.name) &&
        (command.manager === "npm" || !headScripts.binaries.has(command.name));
      removed = baseScripts?.scripts.has(command.name) === true;
    }
    if (!stale || !(touched || removed)) return;
    offerFinding(pending, "SI01", path, command.line, "command", commandToken(command.manager, command.name));
  };

  for (const file of staleInstructionFiles(input.agentSetup)) {
    const text = texts.get(file.path);
    if (text === undefined) continue;
    const fileTouched = facts.touched.has(file.path);
    const dir = directoryOf(file.path);
    const tokens = scanInstructionTokens(text);

    // SI01: only the instruction files that apply to the whole repository are compared with the root manifests.
    if (instructionScope(file) === "") {
      for (const command of tokens.commands) commandFinding(command, file.path, fileTouched);
    }

    // SI02 and SI03.
    for (const reference of tokens.references) {
      const candidates = candidatesOf(reference, dir);
      if (candidates.length === 0) continue;
      const removed = removedByChange(reference, candidates, facts);
      if (!removed && !pathShaped(reference, candidates, dir, index, dependencies)) continue;
      if (exists(reference, candidates, index) || !(fileTouched || removed)) continue;
      const id = reference.kind === "path" ? "SI02" : "SI03";
      offerFinding(pending, id, file.path, reference.line, reference.kind, referenceToken(reference, candidates));
    }
  }

  // SI01 and SI02 for the command hooks of the agent settings and Codex hook files (CORE-627, CORE-826).
  for (const path of staleSettingsPaths(input.repoFiles)) {
    const text = settingsTexts.get(path);
    if (text === undefined) continue;
    const fileTouched = facts.touched.has(path);
    const anchor = hookAnchor(path);
    const anchorNormalized = anchor === "" || normalize(anchor) + "/" === anchor;
    const tokens = scanHookCommands(text, isCodexHooksPath(path) ? "CODEX_PROJECT_DIR" : "CLAUDE_PROJECT_DIR");
    // A nested settings file runs in its own project directory: only the root ones are compared with the root manifests.
    if (anchor === "") for (const command of tokens.commands) commandFinding(command, path, fileTouched);
    for (const reference of tokens.references) {
      const candidates = hookCandidates(reference, anchor, anchorNormalized);
      if (candidates.length === 0) continue;
      const removed = candidates.some((candidate) => facts.removed.has(candidate));
      if (!removed && candidates.every((c) => throughUntrackedDotDir(c, reference.extensionless, index))) continue;
      if (candidates.some((c) => index.files.has(c) || index.dirs.has(c)) || !(fileTouched || removed)) continue;
      const token = candidates[0] as string;
      offerFinding(pending, "SI02", path, reference.line, "path", isSafePathToken(token) ? token : undefined);
    }
    // No later finding names this settings file: its findings go to `found` now, so only 20 per id are held.
    settleFindings(pending, path, found, omittedEarly);
  }
  for (const path of [...pending.keys()]) settleFindings(pending, path, found, omittedEarly);
  const capped = capStale(found);
  for (const id of STALE_IDS) {
    const early = omittedEarly[id];
    if (early !== undefined) capped.omitted[id] = (capped.omitted[id] ?? 0) + early;
  }
  return capped;
}

/** De-duplicate, sort, and keep at most 20 findings per file and id and 100 in all. */
function capStale(found: StaleFinding[]): { findings: StaleFinding[]; omitted: Partial<Record<StaleId, number>> } {
  const seen = new Set<string>();
  const unique = found.filter((finding) => {
    const key = `${finding.id}\0${finding.path}\0${finding.line}\0${finding.token ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  unique.sort(
    (a, b) =>
      byCodeUnit(a.path, b.path) ||
      a.line - b.line ||
      byCodeUnit(a.id, b.id) ||
      byCodeUnit(a.token ?? "", b.token ?? ""),
  );
  const perFile = new Map<string, number>();
  const omitted: Partial<Record<StaleId, number>> = {};
  const findings: StaleFinding[] = [];
  for (const finding of unique) {
    const key = `${finding.id}\0${finding.path}`;
    const count = (perFile.get(key) ?? 0) + 1;
    perFile.set(key, count);
    if (count > MAX_STALE_PER_FILE || findings.length >= MAX_STALE_FINDINGS) {
      omitted[finding.id] = (omitted[finding.id] ?? 0) + 1;
      continue;
    }
    findings.push(finding);
  }
  return { findings, omitted };
}

const STALE_IDS: readonly StaleId[] = ["SI01", "SI02", "SI03"];
/** Most locations a message names; the rest are counted. */
const MAX_NAMED_LOCATIONS = 5;

/** A repo path as one code span on one line (see report.ts `codeSpan`). */
function span(text: string): string {
  return `\`${replaceUnsafeChars(text, "�").replace(/`/g, "'")}\``;
}

/** The fixed words of each message: the subject before the locations and the advice after. */
const STALE_TEXT: Readonly<Record<StaleId, { code: MessageCode; level: "warn"; text: string; after: string }>> = {
  SI01: {
    code: "SETUP_STALE_SI01",
    level: "warn",
    text: "Agent instruction files name commands that the root package.json or Makefile does not define",
    after: "An agent that runs them fails or improvises; fix the command or the instruction.",
  },
  SI02: {
    code: "SETUP_STALE_SI02",
    level: "warn",
    text: "Agent instruction files name paths that are not in the repository",
    after: "An agent that follows them looks in the wrong place; fix the path or the instruction.",
  },
  SI03: {
    code: "SETUP_STALE_SI03",
    level: "warn",
    text: "Agent instruction files tell the agent to read files that are not in the repository",
    after: "Fix the link or import, or restore the file.",
  },
};

/** The fixed words of SI01 and SI02 when at least one finding is a hook command of an agent settings file. */
const STALE_HOOK_TEXT: Readonly<Partial<Record<StaleId, { text: string; after: string }>>> = {
  SI01: {
    text: "Agent instruction files or settings hooks name commands that the root package.json or Makefile does not define",
    after: "A hook or an agent that runs them fails; fix the command, the instruction or the hook.",
  },
  SI02: {
    text: "Agent instruction files or settings hooks name paths that are not in the repository",
    after:
      "A hook that runs them fails and an agent that follows them looks in the wrong place; fix the path, the instruction or the hook.",
  },
};

/**
 * One message per stale-instruction id found, in id order, each `warn`. Each names up to 5
 * locations as `path:line` code spans, then how many more there are (the caps' omitted findings included). Fixed words,
 * paths and numbers only: never a token or any other text of an instruction or settings file. SI01 and SI02 say
 * "settings hooks" too when one of their findings is in an agent settings file.
 */
export function staleInstructionMessages(
  findings: readonly StaleFinding[],
  omitted: Partial<Record<StaleId, number>>,
): Message[] {
  const messages: Message[] = [];
  for (const id of STALE_IDS) {
    const own = findings.filter((finding) => finding.id === id);
    if (own.length === 0) continue;
    const { code, level } = STALE_TEXT[id];
    const hook = own.some((finding) => isStaleHookPath(finding.path)) ? STALE_HOOK_TEXT[id] : undefined;
    const { text, after } = hook ?? STALE_TEXT[id];
    const named = own
      .slice(0, MAX_NAMED_LOCATIONS)
      .map((finding) => span(`${finding.path}:${finding.line}`))
      .join(", ");
    const more = own.length - Math.min(own.length, MAX_NAMED_LOCATIONS) + (omitted[id] ?? 0);
    messages.push({ level, code, text: `${text}: ${named}${more > 0 ? ` and ${more} more` : ""}. ${after}` });
  }
  return messages;
}
