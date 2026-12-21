/**
 * Stale hook commands (CORE-627, CORE-826, signals SI01 and SI02): the command hooks of the agent settings and hook
 * files (`.claude/settings.json`, `.claude/settings.local.json` and `.codex/hooks.json`, at the root or nested) that
 * run a package-manager script, a make target or a repository file. Only `type: "command"` handlers are read, in the
 * shell form (`command`) and, in Claude Code's files, the exec form (`command` plus `args`). A shell-form command is
 * read only when it is one plain command: a pipe, `&&`, `||`, `;`, a subshell, a redirect, a glob, a backslash, a
 * backtick, a comment or any variable but `CLAUDE_PROJECT_DIR` in Claude Code's files (any variable at all in
 * `.codex/hooks.json`) makes the whole command unreadable, so it names nothing. One pass over each command's
 * characters, no regular expression. Pure; never throws.
 */
import { type JsonValue, parseSettingsJson } from "../policy/settings/json.js";
import { commandWordAt } from "./instructionLines.js";
import { classifyPath, isDirectoryWord, type ScriptCommand, scriptCommandsOf } from "./staleScan.js";

/** The most command hooks of one settings file that are read; the rest are not checked. */
export const MAX_HOOK_COMMANDS_PER_FILE = 500;
/** The longest hook command (or exec-form word) that is read, in code units; a longer one names nothing. */
export const MAX_HOOK_COMMAND_CHARS = 4096;
/** The most words of one hook command that are read; a command with more names nothing. */
export const MAX_HOOK_WORDS = 64;

/** A script or make target a hook command runs, at the 1-based line of the word that names it in the settings file. */
export interface HookCommand {
  manager: ScriptCommand["manager"];
  name: string;
  line: number;
}

/**
 * A repository path a hook command runs or passes, at the 1-based line of its word in the settings file. `token` is the
 * path as read from the project directory (`${CLAUDE_PROJECT_DIR}/` and leading `./` stripped, `..` resolved; a path
 * that leaves the project directory is not read).
 */
export interface HookReference {
  token: string;
  line: number;
  /** True for a token without a known extension (read only when anchored on the project directory or on `./`). */
  extensionless: boolean;
}

export interface HookTokens {
  commands: HookCommand[];
  references: HookReference[];
}

/**
 * The tool that runs a hook file's commands. Claude Code sets `CLAUDE_PROJECT_DIR` and has the exec form. Codex runs a
 * project hook with no variable of its own (it sets `PLUGIN_ROOT` and `PLUGIN_DATA` for plugin hooks only) and reads
 * `command` alone (`codex-rs/hooks/src/engine/discovery.rs`), so in `.codex/hooks.json` every variable makes a command
 * name nothing, and so does a handler with `args`.
 */
export type HookRunner = "claude-code" | "codex";

/** The project directory variable each runner sets for a hook command, or null for none. */
const PROJECT_VARS: Readonly<Record<HookRunner, string | null>> = {
  "claude-code": "CLAUDE_PROJECT_DIR",
  codex: null,
};

/** Stands for the project directory in a word: a code point no read word holds (control characters are refused). */
const PROJECT_DIR = "\u0000";

/** Characters that make a shell-form command unreadable outside quotes. */
const SHELL_SPECIAL: ReadonlySet<string> = new Set([
  "|",
  "&",
  ";",
  "<",
  ">",
  "(",
  ")",
  "`",
  "*",
  "?",
  "[",
  "]",
  "{",
  "}",
  "!",
  "\\",
]);

/** Command words whose arguments are files they create, move, remove or print, not files they run: never read. */
const NO_PATH_COMMANDS: ReadonlySet<string> = new Set([
  "touch",
  "mkdir",
  "rm",
  "rmdir",
  "cp",
  "mv",
  "ln",
  "tee",
  "echo",
  "printf",
]);

const isNameCode = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95;
const isControlCode = (code: number) => code < 0x20 || code === 0x7f;

/** The length of a `${<projectVar>}` or `$<projectVar>` reference at `at`, or 0 for any other `$` or no variable. */
function projectVarAt(text: string, at: number, projectVar: string | null): number {
  if (projectVar === null) return 0;
  if (text.startsWith(`\${${projectVar}}`, at)) return projectVar.length + 3;
  if (text.startsWith(`$${projectVar}`, at) && !isNameCode(text.charCodeAt(at + projectVar.length + 1))) {
    return projectVar.length + 1;
  }
  return 0;
}

/**
 * The words of a shell-form hook command as `sh` splits them, with the project directory variable replaced by a
 * marker; null when the command is not one plain command (see the module comment), is empty, or is longer than
 * `MAX_HOOK_COMMAND_CHARS` or `MAX_HOOK_WORDS` words. Single and double quotes are removed as `sh` removes them; inside
 * double quotes a backtick, a backslash or any variable but the project directory makes the command unreadable too.
 */
export function hookShellWords(command: string, runner: HookRunner = "claude-code"): string[] | null {
  if (command.length > MAX_HOOK_COMMAND_CHARS) return null;
  const projectVar = PROJECT_VARS[runner];
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let i = 0;
  const end = command.length;
  while (i < end) {
    const char = command[i] as string;
    const code = command.charCodeAt(i);
    if (char === " " || char === "\t") {
      if (inWord) {
        words.push(word);
        if (words.length > MAX_HOOK_WORDS) return null;
        word = "";
        inWord = false;
      }
      i++;
      continue;
    }
    if (isControlCode(code)) return null;
    if (char === "#" && !inWord) return null;
    if (char === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return null;
      for (let j = i + 1; j < close; j++) if (isControlCode(command.charCodeAt(j))) return null;
      word += command.slice(i + 1, close);
      inWord = true;
      i = close + 1;
      continue;
    }
    if (char === '"') {
      inWord = true;
      i++;
      for (;;) {
        if (i >= end) return null;
        const inner = command[i] as string;
        if (inner === '"') {
          i++;
          break;
        }
        if (inner === "`" || inner === "\\" || isControlCode(command.charCodeAt(i))) return null;
        if (inner === "$") {
          const length = projectVarAt(command, i, projectVar);
          if (length === 0) return null;
          word += PROJECT_DIR;
          i += length;
          continue;
        }
        word += inner;
        i++;
      }
      continue;
    }
    if (char === "$") {
      const length = projectVarAt(command, i, projectVar);
      if (length === 0) return null;
      word += PROJECT_DIR;
      inWord = true;
      i += length;
      continue;
    }
    if (SHELL_SPECIAL.has(char)) return null;
    word += char;
    inWord = true;
    i++;
  }
  if (inWord) words.push(word);
  if (words.length === 0 || words.length > MAX_HOOK_WORDS) return null;
  return words;
}

/** An exec-form word: taken as it is (no shell), but a leading project directory variable becomes the marker. */
function execWord(raw: string, projectVar: string | null): string {
  if (raw.length > MAX_HOOK_COMMAND_CHARS || raw.includes(PROJECT_DIR)) return "";
  const length = projectVarAt(raw, 0, projectVar);
  return length === 0 ? raw : PROJECT_DIR + raw.slice(length);
}

/**
 * The repository path a hook word names, or null. A word anchored on the project directory (`${CLAUDE_PROJECT_DIR}/x`)
 * or on `./` is a path by position; any other word counts only when it has a known file extension (`node x.cjs`,
 * `python3 scripts/hook.py`). The guards of `classifyPath` apply (no URL, flag, glob, variable, `~`, absolute path,
 * `node_modules` or build output, `.env` file), and a name with `.local` is local by convention.
 */
function hookReference(word: string, line: number): HookReference | null {
  let raw = word;
  let anchored = false;
  if (raw.startsWith(PROJECT_DIR)) {
    raw = raw.slice(PROJECT_DIR.length);
    if (!raw.startsWith("/")) return null;
    raw = raw.slice(1);
    anchored = true;
  }
  if (raw.includes(PROJECT_DIR)) return null;
  if (raw.startsWith("./")) anchored = true;
  const reference = classifyPath(raw, "path", !anchored, line);
  if (reference === null) return null;
  if (!anchored && reference.extensionless) return null;
  const token = withinProject(reference.token);
  if (token === null) return null;
  const name = token.slice(token.lastIndexOf("/") + 1);
  if (name.includes(".local")) return null;
  return { token, line, extensionless: reference.extensionless };
}

/** A path with its `.` and `..` segments resolved, or null when it leaves the project directory. */
function withinProject(path: string): string | null {
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(segment);
  }
  return out.length === 0 ? null : out.join("/");
}

/** One command hook's words, each with the line of the JSON string it comes from. */
interface HookWords {
  words: string[];
  lines: number[];
}

/** The words of one handler, or null when it is not a readable command hook (an exec form in a Codex file is not one). */
function handlerWords(handler: JsonValue, runner: HookRunner): HookWords | null {
  if (handler.type !== "object") return null;
  const type = handler.members.get("type")?.value;
  const command = handler.members.get("command")?.value;
  if (type?.type !== "string" || type.value !== "command") return null;
  if (command?.type !== "string" || command.value === "") return null;
  const args = handler.members.get("args")?.value;
  if (args === undefined) {
    const words = hookShellWords(command.value, runner);
    return words === null ? null : { words, lines: words.map(() => command.line) };
  }
  // The exec form: the program and its arguments, no shell. Codex has none, so what it would run is not known.
  if (runner === "codex") return null;
  const projectVar = PROJECT_VARS[runner];
  if (args.type !== "array" || args.items.length + 1 > MAX_HOOK_WORDS) return null;
  const words = [execWord(command.value, projectVar)];
  const lines = [command.line];
  for (const item of args.items) {
    if (item.type !== "string") return null;
    words.push(execWord(item.value, projectVar));
    lines.push(item.line);
  }
  return { words, lines };
}

/** The command hooks of a parsed settings file, in file order, at most `MAX_HOOK_COMMANDS_PER_FILE`. */
function commandHooks(root: JsonValue, runner: HookRunner): HookWords[] {
  const out: HookWords[] = [];
  if (root.type !== "object") return out;
  const hooks = root.members.get("hooks")?.value;
  if (hooks?.type !== "object") return out;
  for (const event of hooks.members.values()) {
    if (event.value.type !== "array") continue;
    for (const group of event.value.items) {
      if (group.type !== "object") continue;
      const handlers = group.members.get("hooks")?.value;
      if (handlers?.type !== "array") continue;
      for (const handler of handlers.items) {
        if (out.length >= MAX_HOOK_COMMANDS_PER_FILE) return out;
        const words = handlerWords(handler, runner);
        if (words !== null) out.push(words);
      }
    }
  }
  return out;
}

/**
 * The scripts, make targets and repository paths the command hooks of one agent settings or hook file run, each at the
 * line of the word that names it (the `command` string, or the `args` element in the exec form). A file that is not a
 * JSON object, or that the settings reader refuses (not JSON, too deep), names nothing. The command word and the words
 * after it are read as paths, except the script or target names; a command after `cd`, or whose command word creates,
 * moves, removes or prints files (`touch`, `mkdir`, `rm`, `cp`, `mv`, `ln`, `tee`, `echo`, `printf`), names no path.
 */
export function scanHookCommands(text: string, runner: HookRunner = "claude-code"): HookTokens {
  const commands: HookCommand[] = [];
  const references: HookReference[] = [];
  const parsed = parseSettingsJson(text, { jsonc: false });
  if (!parsed.ok) return { commands, references };
  for (const { words, lines } of commandHooks(parsed.value, runner)) {
    const at = commandWordAt(words);
    const first = words[at];
    if (first === undefined || isDirectoryWord(first)) continue;
    const named = new Set<number>();
    for (const script of scriptCommandsOf(words, at)) {
      named.add(script.index);
      commands.push({ manager: script.manager, name: script.name, line: lines[script.index] as number });
    }
    if (NO_PATH_COMMANDS.has(first)) continue;
    for (let i = at; i < words.length; i++) {
      if (named.has(i)) continue;
      const reference = hookReference(words[i] as string, lines[i] as number);
      if (reference !== null) references.push(reference);
    }
  }
  return { commands, references };
}
