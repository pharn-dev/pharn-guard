import type { PackageScripts } from "./packageScripts.js";
import { WRAPPER_VERBOSITY } from "./ti11Keys.js";

/**
 * Whether a test command respelled in place is the same test run (TI11's in-place rule, `ti11InPlace.ts`). A command
 * becomes `{ family, args, flags, python }` or null (not read, so no excuse). Everything here only withdraws an excuse
 * when it is unsure: a command it cannot read is null.
 */

/**
 * A token of a command the reader accepts: a shell operator, a quote, a glob, `$` or a backslash makes the command
 * unreadable, so nothing excuses it.
 */
const PLAIN_TOKEN = /^[\w.,:=/@+-]+$/;

/** Whether a token is plain (see `PLAIN_TOKEN`): no quote, shell operator, glob, `$` or backslash. */
export function isPlainToken(token: string): boolean {
  return PLAIN_TOKEN.test(token);
}

/**
 * The most script lookups one name may take, the name's own lookup being the first: `npm run test:coverage` with the body
 * `vitest run --coverage` is 1 hop, and a script whose body is `npm run test:coverage` is 2. A name that would take a
 * fifth lookup is not resolved.
 */
export const MAX_SCRIPT_HOPS = 4;

/** The runners a JS launcher may start, and the JS families. */
const JS_FAMILIES: ReadonlySet<string> = new Set(["vitest", "jest", "mocha", "playwright"]);

/** The Python families a command may start directly: pytest, tox and nox. `unittest` only comes from `python -m`. */
const PY_FAMILIES: ReadonlySet<string> = new Set(["pytest", "tox", "nox"]);

/** The Python environment wrappers read: they are stripped only before a Python family. */
const PY_WRAPPERS: ReadonlySet<string> = new Set(["uv", "poetry"]);

/**
 * The launchers that can run a `package.json` script of the runner's name before they run its binary: bare `pnpm` and
 * bare `yarn`. `pnpm exec`, `pnpm dlx`, `npx`, `bunx`, `bun x` and `npm exec` run a binary and are not on this list.
 */
const SCRIPT_RUNNING_LAUNCHERS: ReadonlySet<string> = new Set(["pnpm", "yarn"]);

/** The package managers whose script forms are read. */
const SCRIPT_MANAGERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn"]);

/**
 * The report flags, taken out of the arguments and matched whole, never by prefix: the two bare switches and the value
 * flags, which need at least one character after the `=`. Every other flag is an argument.
 */
const REPORT_SWITCHES: ReadonlySet<string> = new Set(["--coverage", "--cov"]);
const REPORT_VALUE_PREFIXES: readonly string[] = [
  "--coverage.reporter=",
  "--cov=",
  "--cov-report=",
  "--junitxml=",
  "--reporter=",
];

/** The test run a command starts, as far as the reader can tell. */
export interface CanonicalRun {
  family: string;
  args: string[];
  flags: string[];
  /** A Python wrapper was stripped or a `-m` form was rewritten, so the Python gate must be closed. */
  python: boolean;
}

/** One read of a script: the script it runs next, or the run it starts. */
export type Step = { next: string } | { run: CanonicalRun };

/** The root scripts of a call and the two memos over them: `step` per name and `resolved` per name. */
export interface ScriptTable {
  scripts: PackageScripts;
  step: Map<string, Step | null>;
  resolved: Map<string, { run: CanonicalRun; hops: number } | null>;
}

/** What the in-place rule reads besides the pair of lines; each part is computed lazily and at most once. */
export interface InPlaceContext {
  /** The root scripts this file's respelling may resolve through, or null when the gates withdraw them. */
  scripts(): ScriptTable | null;
  /** Whether the diff touches a Python project file or a file that can shadow the module `python -m` imports. */
  pythonTouched(): boolean;
  /**
   * Whether the diff is a move from Poetry to uv in which nothing changes what `uv run pytest` starts, as far as the
   * change, the tree and this file show (`ti11PoetryToUv.ts`). Asked only for `poetry run pytest` to `uv run pytest`.
   */
  poetryToUv(): boolean;
  /** Whether a respelling inside a `run:` block may be read at all (`leavesBlockAlone` in `ti11PoetryToUv.ts`). */
  blockLeftAlone(): boolean;
  /** `pythonTouched()` over the whole change, vendored files included: what a `run:` block is held to. */
  pythonTouchedAnywhere(): boolean;
  /** `scripts()` with the package-manager config read over the whole change too: what a `run:` block is held to. */
  blockScripts(): ScriptTable | null;
  /** Whether an argument of a pytest command names a path of the whole change (`ti11Arguments.ts`). */
  namesChangedPath(command: string): boolean;
  /** Whether a run the pair resolves to, through a script too, keeps the finding whatever the other side is. */
  refusesRun?(run: CanonicalRun): boolean;
  /**
   * Whether this file's diff adds or removes a line whose key is `working-directory` (a step's, a job's or a workflow's
   * `defaults.run`): a respelled command may then run in another directory, so no pair of the file is the same run.
   */
  workingDirectoryChanged(): boolean;
}

/** The result of reading a package-manager command as a script form. */
type ScriptForm = { name: string } | "invalid" | null;

/**
 * Whether the tokens are a script form, and its script name. A form whose first token is a package manager and whose
 * second is `run`, `run-script`, `test`, `t` or a name holding `:` is a script form and never falls through to the
 * launcher rule: it is `invalid` when it is not one of the exact forms (`npm test`, `npm t`, `npm run <name>`,
 * `npm run-script <name>`, `pnpm run <name>`, `yarn run <name>`, and `pnpm <name>` or `yarn <name>` where the name is
 * `test` or holds `:`).
 */
function scriptForm(tokens: readonly string[]): ScriptForm {
  const manager = tokens[0] as string;
  const second = tokens[1];
  if (!SCRIPT_MANAGERS.has(manager) || second === undefined) return null;
  const isForm =
    second === "run" || second === "run-script" || second === "test" || second === "t" || second.includes(":");
  if (!isForm) return null;
  if (tokens.length === 2) {
    if (manager === "npm" && (second === "test" || second === "t")) return { name: "test" };
    if ((manager === "pnpm" || manager === "yarn") && (second === "test" || second.includes(":"))) {
      return { name: second };
    }
    return "invalid";
  }
  if (tokens.length === 3) {
    const name = tokens[2] as string;
    if (second === "run" || (manager === "npm" && second === "run-script")) return { name };
  }
  return "invalid";
}

/** Whether a bare `pnpm` or `yarn` may stand for the runner: the script table is read and holds no script of that name. */
type BareLauncherCheck = (runner: string) => boolean;

/** The runner command (family and the tokens after it) a command starts after one leading launcher, or null. */
function startOf(
  tokens: readonly string[],
  bareOk: BareLauncherCheck,
): { family: string; rest: readonly string[]; python: boolean } | null {
  const first = tokens[0] as string;
  let at = -1;
  let bare = false;
  if (first === "npx" || first === "bunx") at = 1;
  else if (first === "bun" && tokens[1] === "x") at = 2;
  else if (first === "npm" && tokens[1] === "exec") at = 2;
  else if (first === "pnpm" && (tokens[1] === "exec" || tokens[1] === "dlx")) at = 2;
  else if (SCRIPT_RUNNING_LAUNCHERS.has(first)) {
    at = 1;
    bare = true;
  }
  if (at >= 0) {
    const runner = tokens[at];
    if (runner === undefined || !JS_FAMILIES.has(runner)) return null;
    if (bare && !bareOk(runner)) return null;
    return { family: runner, rest: tokens.slice(at + 1), python: false };
  }
  let python = false;
  let from = 0;
  if (PY_WRAPPERS.has(first) && tokens[1] === "run") {
    python = true;
    from = 2;
    while (WRAPPER_VERBOSITY.has(tokens[from] as string)) from += 1;
  }
  const head = tokens[from];
  if (head === undefined) return null;
  if (head === "python" || head === "python3") {
    if (tokens[from + 1] !== "-m") return null;
    const module = tokens[from + 2];
    if (module !== "pytest" && module !== "unittest") return null;
    return { family: module, rest: tokens.slice(from + 3), python: true };
  }
  if (PY_FAMILIES.has(head)) return { family: head, rest: tokens.slice(from + 1), python };
  if (from === 0 && JS_FAMILIES.has(head)) return { family: head, rest: tokens.slice(1), python: false };
  return null;
}

/** Whether a token is a report flag of the seven, matched whole. */
export function isReportFlag(token: string): boolean {
  if (REPORT_SWITCHES.has(token)) return true;
  return REPORT_VALUE_PREFIXES.some((prefix) => token.startsWith(prefix) && token.length > prefix.length);
}

/**
 * A command read as a test run with no script table: one leading launcher stripped, the family, the report flags taken
 * out and the other tokens kept in order as arguments. Null when a token is not plain or the command starts no family.
 */
function runOf(tokens: readonly string[], bareOk: BareLauncherCheck): CanonicalRun | null {
  const start = startOf(tokens, bareOk);
  if (start === null) return null;
  const args: string[] = [];
  const flags: string[] = [];
  for (const token of start.rest) (isReportFlag(token) ? flags : args).push(token);
  if (start.family === "vitest" && bareVitest(args)) args.unshift("run");
  return { family: start.family, args, flags, python: start.python };
}

/**
 * Whether a vitest command names no subcommand: no argument left after the report flags, or a first argument that is a
 * flag. Such a `vitest` reads as `vitest run`, because with `CI` set (GitHub Actions sets it) vitest runs the suite once
 * and does not watch. A first argument that is a word (`watch`, `dev`, a filter) is left as it is, so only an exact
 * `vitest run` matches.
 */
function bareVitest(args: readonly string[]): boolean {
  const first = args[0];
  return first === undefined || first.startsWith("-");
}

function plainTokens(command: string): string[] | null {
  const tokens = command.trim().split(/\s+/);
  if (tokens.length === 0 || tokens[0] === "") return null;
  return tokens.every(isPlainToken) ? tokens : null;
}

/** One read of a script by name (memoised per name): null when it cannot be read, else the next script or the run. */
function stepOf(table: ScriptTable, name: string): Step | null {
  if (table.step.has(name)) return table.step.get(name) ?? null;
  const read = readStep(table, name);
  table.step.set(name, read);
  return read;
}

function readStep(table: ScriptTable, name: string): Step | null {
  const { scripts } = table;
  if (scripts.lines.has(`pre${name}`) || scripts.lines.has(`post${name}`)) return null;
  const body = scripts.values.get(name);
  if (body === undefined) return null;
  const tokens = plainTokens(body);
  if (tokens === null) return null;
  const form = scriptForm(tokens);
  if (form === "invalid") return null;
  if (form !== null) return { next: form.name };
  const run = runOf(tokens, (runner) => !scripts.lines.has(runner));
  return run === null ? null : { run };
}

/**
 * The run a script name resolves to, by an iterative walk over `stepOf` (never recursion). The walk takes at most
 * `MAX_SCRIPT_HOPS` lookups, so it is finite whatever the scripts hold. It gives null when it meets null, a name it has
 * already visited (a cycle) or would take a fifth lookup. The memo holds only results that hold for the name whatever
 * path reached it: the start's result always, and, when the walk ends at a run, the run for every name it passed, each
 * with its own count. A walk that ends in null stores only its start, because a name further down may still be within
 * the bound from itself.
 */
function resolveScript(table: ScriptTable, name: string): CanonicalRun | null {
  const memo = table.resolved.get(name);
  if (memo !== undefined) return memo === null ? null : memo.run;
  const path: string[] = [];
  let current = name;
  for (;;) {
    if (path.length >= MAX_SCRIPT_HOPS || path.includes(current)) break;
    path.push(current);
    const read = stepOf(table, current);
    if (read === null) break;
    if ("run" in read) {
      for (const [index, passed] of path.entries()) {
        table.resolved.set(passed, { run: read.run, hops: path.length - index });
      }
      return read.run;
    }
    current = read.next;
  }
  table.resolved.set(name, null);
  return null;
}

/** The canonical run of a command, reading a script through the context only when the command needs one. */
function canonicalOf(command: string, context: InPlaceContext): CanonicalRun | null {
  const tokens = plainTokens(command);
  if (tokens === null) return null;
  const form = scriptForm(tokens);
  if (form === "invalid") return null;
  if (form !== null) {
    const table = context.scripts();
    return table === null ? null : resolveScript(table, form.name);
  }
  return runOf(tokens, (runner) => {
    const table = context.scripts();
    return table !== null && !table.scripts.lines.has(runner);
  });
}

/** Whether every report flag of `removed` is among `added`, counted. */
function carriesReportFlags(added: readonly string[], removed: readonly string[]): boolean {
  const left = new Map<string, number>();
  for (const flag of added) left.set(flag, (left.get(flag) ?? 0) + 1);
  for (const flag of removed) {
    const count = left.get(flag) ?? 0;
    if (count === 0) return false;
    left.set(flag, count - 1);
  }
  return true;
}

function withoutWrapperVerbosity(tokens: readonly string[]): string[] {
  let from = 2;
  while (WRAPPER_VERBOSITY.has(tokens[from] as string)) from += 1;
  return [...tokens.slice(0, 2), ...tokens.slice(from)];
}

/**
 * Whether the pair is `poetry run pytest <args>` that became `uv run pytest <args>`, token for token. Only a space and a
 * tab separate tokens here, as in a shell, so a command with any other white space is not that pair. A verbosity option of
 * the wrapper itself (`poetry run -q pytest`) is left out on both sides.
 */
export function isPoetryToUvPytest(removed: string, added: string): boolean {
  const from = withoutWrapperVerbosity(removed.trim().split(/[ \t]+/));
  const to = withoutWrapperVerbosity(added.trim().split(/[ \t]+/));
  if (from[0] !== "poetry" || to[0] !== "uv" || from.length !== to.length) return false;
  if (from[1] !== "run" || from[2] !== "pytest") return false;
  return from.slice(1).every((token, index) => token === to[index + 1]);
}

/**
 * Whether `added` starts the same test run as `removed`: both read as a run, the families are equal, the argument lists
 * are equal in order, and every report flag of the removed command is among the replacement's, spelled the same and
 * counted. When a side has `python` set, the Python gate must also be closed, or the pair must be `poetry run pytest` to
 * `uv run pytest` in a plain move from Poetry to uv (`context.poetryToUv()`). `context.scripts()` is called only when a
 * side is a script form or has a bare `pnpm` or `yarn` before a runner, and `context.pythonTouched()` only when a side
 * has `python` set, so a pair that needs neither reads no source.
 */
export function sameTestRun(removed: string, added: string, context: InPlaceContext): boolean {
  if (context.workingDirectoryChanged()) return false;
  const from = canonicalOf(removed, context);
  if (from === null) return false;
  const to = canonicalOf(added, context);
  if (to === null) return false;
  if (context.refusesRun?.(from) || context.refusesRun?.(to)) return false;
  if (from.family !== to.family) return false;
  if (from.args.length !== to.args.length || from.args.some((arg, index) => arg !== to.args[index])) return false;
  if (!carriesReportFlags(to.flags, from.flags)) return false;
  if ((from.python || to.python) && context.pythonTouched()) {
    return isPoetryToUvPytest(removed, added) && context.poetryToUv();
  }
  return true;
}
