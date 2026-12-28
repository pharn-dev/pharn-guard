import { PM_PLAIN_FLAGS, PM_VALUE_FLAG_EQUALS, PM_VALUE_FLAGS } from "./packageManagerFlags.js";
import { brackets, commandWords, splitScript } from "./scriptCommands.js";
import { flagName } from "./scriptPositionals.js";

/**
 * Whether a `package.json` test script still starts a test run (TI10). The other TI10 kinds look for what a script
 * gained (`|| true`, a filter); this one asks what is left of it when the runner itself is replaced, as in
 * `"test": "vitest run"` to `"test": "tsc --noEmit"`.
 *
 * Every command is placed on this scale, and a script is as good as its best command:
 *
 * - `runs`: a known test runner, or a tool told to run a test task (`turbo run test`).
 * - `maybe`: it says it tests, but nothing here can tell (`node test/index.js`, `make test`, a run under a condition).
 *   At base it is only a guess from a name.
 * - `fails`: it always ends in a failure, so it cannot pass (`exit 1`, the script `npm init` writes).
 * - `unknown`: a program this file does not know (`node build.js`, `./ci.sh`).
 * - `none`: a program that runs no test (a type check, a linter, a build, a shell builtin), or a runner told to run
 *   nothing (`vitest --version`).
 *
 * Only `none` may block, so a name goes on `NO_TESTS` when no use of that program runs a test.
 */
export type TestRun = "runs" | "maybe" | "fails" | "unknown" | "none";

const RANK: Readonly<Record<TestRun, number>> = { none: 0, unknown: 1, fails: 2, maybe: 3, runs: 4 };
const best = (a: TestRun, b: TestRun): TestRun => (RANK[a] >= RANK[b] ? a : b);

/** The scripts of the same `package.json`, by name; null when they are not known (the diff-line reading). */
export type ScriptLookup = ReadonlyMap<string, string> | null;

/** How deep scripts that run scripts, and `sh -c` strings, are followed. */
const MAX_DEPTH = 8;
/** How many different `test:*` patterns are looked up in one `package.json`; past it a pattern is not known. */
const MAX_PATTERNS = 64;
/** How many words after a flag a wrapper's command is looked for in. */
const MAX_TRIES = 8;

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/).filter((word) => word !== ""));

/** Programs that run tests, whatever their arguments, except `NO_RUN_FLAGS` and `NO_RUN_COMMANDS`. */
const RUNNERS = words(`
  vitest jest jest-cli mocha _mocha ava tap tape uvu jasmine karma playwright playwright-test cypress pytest tox nox borp
  qunit wtr web-test-runner rstest exodus-test vows nightwatch wdio testcafe cucumber-js lab mochify airtap ospec zora pta
  jasmine-browser-runner test-storybook bats phpunit rspec tman ts-mocha electron-mocha
`);

/** Runners that run tests only with one of these as their first word: `playwright install` runs none. */
const RUNNER_COMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["playwright", words("test")],
  ["cypress", words("run run-ct")],
  ["karma", words("start run")],
]);
/** Words after a runner that make it run no test. */
const NO_RUN_COMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["vitest", words("list init bench")],
  ["wdio", words("config install repl")],
]);
/** Flags that make a runner print something and run no test, by their `flagName`. */
const NO_RUN_FLAGS = words(`
  --version --help --list --listTests --showConfig --clearCache --init --dryRun --collectOnly --collectonly --co
  --mergeReports --fixtures --markers -h -V
`);
/** Runners where `-v` prints the version; in others (pytest) it only prints more. */
const V_IS_VERSION = words("vitest jest jest-cli tap cypress");

/** Programs that run no test in any use: checkers, linters, formatters, bundlers, file tools and shell builtins. */
const NO_TESTS = words(`
  tsc tsgo vue-tsc svelte-check flow
  eslint oxlint tslint jshint jslint standard semistandard snazzy xo stylelint markdownlint markdownlint-cli2 commitlint
  lint-staged cspell alex actionlint shellcheck prettier biome rome dprint oxfmt knip depcheck madge publint attw syncpack
  installed-check sort-package-json size-limit typedoc
  webpack rollup vite esbuild tsup tsdown unbuild rolldown parcel swc babel sass postcss tailwindcss
  rimraf del-cli cpx cpy mkdirp husky
  echo printf true false exit : cd pwd ls cat rm cp mv mkdir touch sleep wait date export set unset test [ [[ which type for fi done
  esac }
`);

/** Flags that make a task tool, or a package manager, print something and run no task. */
const NO_TASK_FLAGS = words("--dry-run --dry --help -h --graph --version --no-run --list-tests -DskipTests");
/** Tools whose first word is the command (`ng test web`): the words after it name projects or files. */
const COMMAND_TOOLS = words(`
  ng react-scripts vue-cli-service craco wp-scripts ember aegir tsdx vp next nuxt nuxi hardhat kcd-scripts ts-scripts cargo go
  dotnet
`);
/** Tools that run the tasks they are given: tests when one is a test task, none when every one is a `PLAIN_TASK`. */
const TASK_TOOLS = words("turbo nx lerna lage moon wireit");
/** Task tools whose other tasks may run tests too: `gradle build` does. */
const OPEN_TASK_TOOLS = words("gradle gradlew mvn gulp grunt nps");
/** Tools whose tasks are written in a file this check does not read: a test task there is only a `maybe`. */
const FILE_TASK_TOOLS = words("make just task rake cake");
const PLAIN_TASKS = words("build lint typecheck type-check check-types types tsc format fmt dev start serve generate");
const TARGET_FLAGS = words("-t --target --targets --task --tasks");
/** Task-tool flags whose next word is a value, no task. */
const TASK_VALUE_FLAGS = words(`
  -x --exclude-task --network
  --filter -F --scope --project --projects -p --workspace -w --cwd -C --since --concurrency --ignore --exclude -c --config
  --configuration --log-level --log-order --output-style --cache-dir --env-mode --base --head --runner
`);
/** A word that names a test task: `test`, `test:unit`, `-t=test`, `--target=test`, `web:test`. */
const TEST_TASK = /(?:^|[:=,])tests?(?:[:,_-]|$)/;
/** A `test:` name that says it checks something else than behaviour: `test:format`, `test:types`, `test:lint:css`. */
const CHECK_NAME =
  /(?:^|[:=,])tests?[:_-](?:types?|typings|typecheck|type-check|typescript|tsc?|format|fmt|prettier|lint|eslint|oxlint|style|knip|size|build|exports|publint|attw|sherif|bench(?:mark)?|perf|docs?|spelling|licen[cs]es)(?:[:,_-]|$)/;

/** Whether a script or task name says that it checks types, format, lint and the like, and so runs no tests by name. */
export const namesOtherCheck = (name: string): boolean => CHECK_NAME.test(name);
/** Whether a word names a test task; `--targets=test:lib,test:types` names one, `test:types` alone does not. */
const namesTestTask = (word: string): boolean =>
  word.split(/[,=]/).some((part) => TEST_TASK.test(part) && !namesOtherCheck(part));

/** Programs that run the command after their own arguments. */
const WRAPPERS = words(`
  c8 nyc istanbul dotenv dotenvx dotenv-run-script env-cmd xvfb-run op doppler infisical nice timeout gtimeout wait-on
  if-node-version
`);
/** Programs that start a server, wait for it, and then run the tests: each argument is a script, a command or an address. */
const SERVER_WRAPPERS = words("start-server-and-test start-test server-test");
/** The word some wrappers take before the command: `doppler run -- jest`, `istanbul cover test.js`. */
const WRAPPER_COMMANDS = words("run cover");
/** Words after a coverage wrapper that only report. */
const REPORT_ONLY = words("report check-coverage merge");

const JS_RUNTIMES = words("node tsx ts-node ts-node-esm babel-node nodemon electron jiti");
/** Runtime flags that run code from the command line, and ones that only print. */
const EVAL_FLAGS = words("-e --eval -p --print -pe -c --check");
const PRINT_FLAGS = words("-v --version -h --help");
/** Runtime flags whose next word is a value, not the file to run. */
const RUNTIME_VALUE_FLAGS = words(`
  --import -r --require --loader --experimental-loader -C --conditions --env-file --env-file-if-exists --test-reporter --test-reporter-destination
  --test-name-pattern --test-skip-pattern --test-timeout --test-concurrency --test-shard --tsconfig --project -P -O --compilerOptions --cwd
`);
/** A path or a file name that says it tests: `test/index.js`, `scripts/run-tests.sh`, `e2e.mjs`. */
const TEST_PATH = /(?:^|[/._-])(?:tests?|specs?|e2e)(?:[/._-]|$)/i;

const SCRIPT_LISTS = words("run-s run-p npm-run-all npm-run-all2");
const LIST_VALUE_FLAGS = words("--max-parallel --npm-path");
const CONCURRENTLY_VALUE_FLAGS = words(`
  -n --names --name-separator -c --prefix-colors -p --prefix -l --prefix-length -t --timestamp-format -m --max-processes
  --restart-tries --restart-after -s --success --default-input-target --kill-signal --teardown --hide
`);
const SHELLS = words("sh bash zsh dash");
const PACKAGE_MANAGERS = words("npm pnpm yarn bun");
/** Package-manager commands that run no script of the project by themselves. */
const PM_COMMANDS = words(`
  install i ci add remove rm update up upgrade outdated audit pack publish version ls list why dedupe prune link config
  cache fetch store view
`);
const PYTHONS = words("python python3");
const PYTHON_WRAPPERS = words("uv poetry pipenv pdm hatch rye");

/** Shell words that may stand before a command. After the first list the command runs only under a condition. */
const CONDITION_WORDS = words("if then elif else while until do case");
const PREFIX_WORDS = words("! { time exec command builtin nohup");
/** Words that open and close a group of commands. */
const OPENING_WORDS = words("{ if while until for case select");
const CLOSING_WORDS = words("} fi done esac");
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** A file name a shell or a JS runtime runs. */
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|sh)$/;
const ENV_WORDS = words("env cross-env cross-env-shell");

/** A program by its last path segment, without a version (`vitest@4`) or a script extension. */
function programOf(word: string): string {
  const name = word.slice(word.lastIndexOf("/") + 1);
  const at = name.indexOf("@", 1);
  return (at === -1 ? name : name.slice(0, at)).replace(/\.(?:[cm]?js|cmd|exe)$/, "");
}

/**
 * Whether a program is a file of the project: a path outside `node_modules` and the system's `bin` directories, or a JS or
 * shell file. Its name says nothing sure then: `scripts/test` is no shell `test`, and `./vitest` may be any script.
 */
const isProjectFile = (word: string): boolean =>
  SCRIPT_FILE.test(word)
    ? !word.includes("node_modules/")
    : word.includes("/") && !word.includes("node_modules/") && !/^\/(?:usr\/)?(?:local\/)?bin\//.test(word);

const isFlag = (word: string | undefined): boolean => word?.startsWith("-") === true;

class Reader {
  private readonly patterns = new Map<string, TestRun>();
  private readonly memo = new Map<string, TestRun>();
  private readonly open = new Set<string>();
  /** Whether a script that runs itself has no way to stop, by its text. */
  private readonly endless = new Map<string, boolean>();
  /** Whether a hook joins its commands by `&&` alone, by its text. */
  private readonly joined = new Map<string, boolean>();

  /** `first` holds the first copy of each repeated script, the one `node --run` reads; npm and pnpm read the last. */
  constructor(
    private readonly scripts: ScriptLookup,
    private readonly first: ScriptLookup,
  ) {}

  /**
   * A whole script value, or the string of an `sh -c`: the best of the commands the shell reaches. `away` is true when it
   * runs in another directory.
   */
  value(text: string, depth: number, away = false): TestRun {
    if (depth > MAX_DEPTH) return "unknown";
    const { steps } = splitScript(text);
    let result: TestRun = "none";
    /** The pipeline before: what it ran, and whether it (or the `&&` list it ends) is a condition (`[ -n "$CI" ]`, `! tsc`). */
    let before = { run: "none" as TestRun, tested: false };
    /** Whether the status so far is known to be a failure. */
    let failing = false;
    let elsewhere = away;
    /** An `exit` that may have ended the script: what follows only may run. */
    let perhapsOver = false;
    /** How deep the groups are at this command (`( )`, `{ }`, `if … fi`), and the depth outside a conditional one, or -1. */
    let groups = 0;
    let subshells = 0;
    let guard = -1;
    /** The pipeline being read: a `|` joins commands that are reached, skipped and inverted together. */
    let pipe = {
      skipped: false,
      onlyOnFailure: false,
      conditional: false,
      inverted: false,
      failed: false,
      prior: before,
    };
    /** The last place where the script goes on whatever the list before it gave. */
    const lastBreak = steps.findLastIndex(({ after }) => after !== "" && after !== "&&" && after !== "|");
    for (const [index, { command, after }] of steps.entries()) {
      const parts = commandWords(command);
      let at = 0;
      let condition = false;
      let inverted = false;
      let ends = false;
      const { opened, closed } = brackets(command);
      let opens = opened;
      const isPrefix = (word: string) => PREFIX_WORDS.has(word) || CONDITION_WORDS.has(word) || ASSIGNMENT.test(word);
      for (; isPrefix(parts[at] ?? ""); at++) {
        condition ||= CONDITION_WORDS.has(parts[at] as string);
        if (OPENING_WORDS.has(parts[at] as string)) opens += 1;
        if (parts[at] === "!") inverted = !inverted;
        if (parts[at] === "exec") ends = true;
      }
      if (after !== "|") {
        pipe = {
          // `false && vitest run`: never reached.
          skipped: after === "&&" && failing,
          onlyOnFailure: after === "||" && !failing,
          conditional: after === "&&" && before.tested,
          inverted,
          failed: failing,
          prior: before,
        };
      }
      const { onlyOnFailure, prior } = pipe;
      const program = parts[at] ?? "";
      if (program === "for" || program === "select") opens += 1;
      // Every command of a group behind a condition only may run: `tsc || { ls; vitest run; }`.
      const guarded = guard !== -1;
      if (!guarded && opens > 0 && (condition || onlyOnFailure || pipe.conditional || pipe.skipped)) guard = groups;
      const subshell = subshells + opened > 0;
      subshells += opened - closed;
      groups += opens - closed - (CLOSING_WORDS.has(program) ? 1 : 0);
      if (guard !== -1 && groups <= guard) guard = -1;
      if (pipe.skipped) continue;
      let run = this.command(parts, at, depth, elsewhere);
      const fails: boolean = run === "fails" || this.failsAlone(program, parts[at + 1], pipe.failed);
      if (run === "fails") run = "none";
      if ((condition || guarded || perhapsOver) && run === "runs") run = "maybe";
      // `[ -n "$CI" ] && vitest run; tsc` passes without the tests when the condition is false.
      if (pipe.conditional && lastBreak > index && run === "runs") run = "maybe";
      // After `||` a command runs only when the one before it fails. A type check that passes leaves the tests out
      // (`tsc || vitest run`); after a condition or an unknown command they may run, and after a sure failure they do.
      if (onlyOnFailure && RANK[run] > RANK.unknown && RANK[prior.run] < RANK.maybe) {
        run = prior.run === "none" && !prior.tested ? "none" : "maybe";
      }
      result = best(result, run);
      failing = fails && !pipe.inverted && !condition && !guarded && !onlyOnFailure;

      ends ||=
        program === "exit" ||
        (program === "set" && (/^-[a-zA-Z]*n/.test(parts[at + 1] ?? "") || parts.includes("noexec")));
      const next = steps[index + 1]?.after;
      if (ends && !onlyOnFailure && after !== "|" && next !== "|" && next !== "&") {
        const maybeReached =
          condition || guarded || subshell || (after === "&&" && (prior.tested || prior.run === "unknown"));
        if (!maybeReached) break;
        perhapsOver = true;
      }
      // After a `cd` a script name is one of another `package.json`.
      if (program === "cd" || program === "pushd") elsewhere = true;
      const tests = program === "[" || program === "[[" || program === "test";
      before = {
        run: after === "|" ? best(before.run, run) : run,
        tested: tests || pipe.conditional || pipe.inverted,
      };
    }
    // An `exit` before may have ended the script with a pass.
    return failing && !perhapsOver ? best(result, "fails") : result;
  }

  /** Whether a shell builtin always fails: `false`, `exit 1`, and an `exit` that keeps a failed status. */
  private failsAlone(program: string, argument: string | undefined, failing: boolean): boolean {
    if (program === "false") return true;
    if (program !== "exit") return false;
    // A status is one byte: `exit 256` passes.
    return argument === undefined ? failing : /^\d+$/.test(argument) && Number(argument) % 256 !== 0;
  }

  /** A script of the same `package.json` by name; undefined when the file has none of that name. */
  private script(name: string, depth: number, lookup: ScriptLookup = this.scripts): TestRun | undefined {
    const text = lookup?.get(name);
    if (text === undefined) return undefined;
    const id = `${lookup === this.scripts ? "last" : "first"}\0${name}`;
    // A script that always runs itself again never ends, so it cannot pass. One that may stop (`||`, `;`) can.
    if (this.open.has(id)) {
      let endless = this.endless.get(text);
      if (endless === undefined) {
        endless = splitScript(text).steps.every(({ after }) => ["", "&&", "|"].includes(after));
        this.endless.set(text, endless);
      }
      return endless ? "runs" : "maybe";
    }
    const key = `${depth}\0${id}`;
    const known = this.memo.get(key);
    if (known !== undefined) return known;
    this.open.add(id);
    const run = this.value(text, depth + 1);
    this.open.delete(id);
    this.memo.set(key, run);
    return run;
  }

  /** A script as a package manager runs it: the tests may run in its `pre` or `post` script. */
  private hooked(name: string, depth: number): TestRun | undefined {
    const run = this.script(name, depth);
    if (run === undefined || RANK[run] >= RANK.maybe) return run;
    return this.besideRuns(name, depth) ? "maybe" : run;
  }

  /** Whether the `pre` or the `post` script of a name runs tests, with a status that counts. */
  besideRuns(name: string, depth: number): boolean {
    return [`pre${name}`, `post${name}`].some(
      (hook) => this.script(hook, depth) === "runs" && this.joinedByAnd(this.scripts?.get(hook) ?? ""),
    );
  }

  private joinedByAnd(text: string): boolean {
    let joined = this.joined.get(text);
    if (joined === undefined) {
      joined = splitScript(text).steps.every(({ after }) => after === "" || after === "&&");
      this.joined.set(text, joined);
    }
    return joined;
  }

  /** A script named by `npm run <name>` and the like. */
  private named(name: string, depth: number, ifPresent: boolean): TestRun {
    const run = this.hooked(name, depth);
    if (run !== undefined) return run;
    if (this.scripts === null) return /^test(?::|$)/.test(name) && !namesOtherCheck(name) ? "runs" : "unknown";
    // A missing script mostly fails the run, but not always: npm has scripts of its own (`env`), the shell may fill in the
    // name, and `if-present` can stand in a config file.
    return ifPresent ? "none" : "unknown";
  }

  /** The names an `npm-run-all` takes: each a script or a `test:*` pattern. In `concurrently` a `*` is any text. */
  private listed(names: readonly string[], depth: number, anyText = false): TestRun {
    let result: TestRun = "none";
    let value = false;
    for (const word of names) {
      if (word === "--") break;
      const skip = value || isFlag(word);
      value = !value && LIST_VALUE_FLAGS.has(word);
      if (skip) continue;
      const name = word.split(" ")[0] as string;
      const plain = /^[\w:./@-]+$/.test(name);
      result = best(result, plain ? this.named(name, depth, false) : this.pattern(name, depth, anyText));
    }
    return result;
  }

  /**
   * The best of the scripts a pattern names. Only one star is read: `*` is one part of a name between colons, `**` as a
   * whole part any number of them. Any other pattern, and one that names no script, is not known.
   */
  private pattern(name: string, depth: number, anyText: boolean): TestRun {
    const key = `${depth}\0${anyText}\0${name}`;
    const known = this.patterns.get(key);
    if (known !== undefined) return known;
    const parts = /^([\w:./@-]*)(\*{1,2})([\w:./@-]*)$/.exec(name);
    if (this.scripts === null || parts === null || this.patterns.size >= MAX_PATTERNS) {
      return this.scripts === null && name.startsWith("test") ? "maybe" : "unknown";
    }
    const [, prefix = "", stars = "", suffix = ""] = parts;
    const whole = (prefix === "" || prefix.endsWith(":")) && (suffix === "" || suffix.startsWith(":"));
    const deep = anyText || (stars === "**" && whole);
    this.patterns.set(key, "unknown");
    let result: TestRun | null = null;
    for (const script of this.scripts.keys()) {
      if (script.length < prefix.length + suffix.length || !script.startsWith(prefix) || !script.endsWith(suffix))
        continue;
      if (!deep && script.slice(prefix.length, script.length - suffix.length).includes(":")) continue;
      result = best(result ?? "none", this.hooked(script, depth) ?? "none");
    }
    this.patterns.set(key, result ?? "unknown");
    return result ?? "unknown";
  }

  private packageManager(parts: readonly string[], start: number, depth: number, away: boolean): TestRun {
    const manager = programOf(parts[start] as string);
    let at = start + 1;
    let elsewhere = away;
    /** Moves over flags, and over the value of a workspace flag. */
    const flags = () => {
      for (; ; at++) {
        const word = parts[at] ?? "";
        // `-w` names a workspace for npm, and is a switch for pnpm.
        if (PM_VALUE_FLAGS.has(word) || (manager === "npm" && word === "-w")) at += 1;
        else if (!isFlag(word)) return;
        else if (!PM_PLAIN_FLAGS.has(word) && !PM_VALUE_FLAG_EQUALS.test(word)) continue;
        elsewhere ||= word !== "--if-present";
      }
    };
    flags();
    const first = parts[at];
    if (first === undefined) return manager === "npm" ? "none" : "unknown";
    const ifPresent = parts.includes("--if-present");
    const own = parts.includes("--") ? parts.slice(at, parts.indexOf("--")) : parts.slice(at);
    if (first !== "exec" && first !== "dlx" && own.some((word) => word === "--help" || word === "-h")) return "none";
    // npm takes its workspace flags after the script name too (`npm run lint --workspaces`).
    for (const word of parts.slice(at)) {
      if (word === "--") break;
      if (word !== "--if-present" && (PM_PLAIN_FLAGS.has(word) || PM_VALUE_FLAGS.has(word))) elsewhere = true;
      if (PM_VALUE_FLAG_EQUALS.test(word)) elsewhere = true;
    }
    if (first === "exec" || first === "dlx") return this.command(parts, at + 1, depth + 1, elsewhere);
    if (first === "workspace") {
      // `yarn workspace <package> [run] <script>`.
      at += parts[at + 2] === "run" ? 3 : 2;
      return this.elsewhereScript(parts, at, depth);
    }
    if (first === "workspaces") {
      const run = parts.indexOf("run", at);
      return run === -1 ? "unknown" : this.elsewhereScript(parts, run + 1, depth);
    }
    if (first === "run" || first === "run-script") {
      at += 1;
      flags();
      const name = parts[at];
      if (name === undefined) return "none";
      if (elsewhere) return this.elsewhereScript(parts, at, depth);
      if (this.scripts?.has(name) !== true && (manager === "bun" || manager === "yarn")) {
        // `bun run` also starts a file, and both start an installed program.
        if (manager === "bun" && /[./]/.test(name)) return this.file(name);
        if (this.scripts !== null) return this.command(parts, at, depth + 1, away);
      }
      return this.named(name, depth, ifPresent);
    }
    if (manager === "bun" && first === "test") return "runs";
    if (first === "test" || (manager === "npm" && (first === "t" || first === "tst"))) {
      return elsewhere ? "runs" : this.named("test", depth, ifPresent);
    }
    if (PM_COMMANDS.has(first)) return "none";
    if (elsewhere) return this.elsewhereScript(parts, at, depth);
    if (manager === "npm") return "unknown";
    // `pnpm <name>`, `yarn <name>` and `bun <name>` run a script of that name, else a program (bun: or a file).
    const run = this.hooked(first, depth);
    if (run !== undefined) return run;
    return manager === "bun" && /[./]/.test(first) ? this.file(first) : this.command(parts, at, depth + 1, away);
  }

  /** A script of another `package.json`, known by its name only; the name may also be a program. */
  private elsewhereScript(parts: readonly string[], at: number, depth: number): TestRun {
    const name = parts[at];
    if (name === undefined) return "unknown";
    return namesTestTask(name) ? "runs" : this.command(parts, at, depth + 1, true);
  }

  /** A file a JS runtime or a shell is given, with the arguments after it. */
  private file(path: string, rest: readonly string[] = []): TestRun {
    const name = path.replace(/^npm:/, "");
    const runner = name
      .split("/")
      .map(programOf)
      .findLast((segment) => RUNNERS.has(segment));
    if (name !== path || name.includes("node_modules/")) {
      if (runner !== undefined) return this.runner(runner, rest);
      if (NO_TESTS.has(programOf(name))) return "none";
    }
    if (runner !== undefined) return "maybe";
    return TEST_PATH.test(path) ? "maybe" : "unknown";
  }

  private runtime(parts: readonly string[], start: number, depth: number): TestRun {
    let at = start + 1;
    let test = false;
    for (; at < parts.length; at++) {
      const flag = parts[at] as string;
      if (!isFlag(flag)) {
        // The word after a flag this reader does not know may be its value.
        const before = parts[at - 1] as string;
        const value = at > start + 1 && isFlag(before) && before.startsWith("--") && !before.includes("=");
        if (!value || flag.includes("/") || SCRIPT_FILE.test(flag)) break;
        if (!parts.slice(at + 1).some((word) => word === "--test" || word.includes("/") || SCRIPT_FILE.test(word)))
          break;
        continue;
      }
      if (PRINT_FLAGS.has(flag)) return "none";
      if (EVAL_FLAGS.has(flag)) return "unknown";
      if (flag === "--test") test = true;
      if (flag === "--run") {
        // `node --run` reads the first copy of a repeated script and runs no hooks.
        const name = parts[at + 1] ?? "";
        return this.first === null
          ? this.named(name, depth, false)
          : (this.script(name, depth, this.first) ?? "unknown");
      }
      if (RUNTIME_VALUE_FLAGS.has(flag)) at += 1;
    }
    if (test) return "runs";
    if (parts[at] === "watch") at += 1;
    const file = parts[at];
    if (file === undefined) return "unknown";
    const run = this.file(file, parts.slice(at + 1));
    // What the file does with its arguments is not known: `node Makefile.js test` says that it tests.
    const says = parts.slice(at + 1).some((word) => !isFlag(word) && TEST_PATH.test(word));
    return run === "unknown" && says ? "maybe" : run;
  }

  /** A runner by its arguments: some only print, or need a command to run tests. */
  private runner(program: string, rest: readonly string[]): TestRun {
    if (rest.some((word) => NO_RUN_FLAGS.has(flagName(word)))) return "none";
    if (V_IS_VERSION.has(program) && rest.includes("-v")) return "none";
    const first = rest.find((word) => !isFlag(word)) ?? "";
    const needs = RUNNER_COMMANDS.get(program);
    if (needs !== undefined) return needs.has(first) ? "runs" : "none";
    return NO_RUN_COMMANDS.get(program)?.has(rest[0] ?? "") === true ? "none" : "runs";
  }

  /** A tool that runs tasks by name. */
  private tasks(program: string, parts: readonly string[], start: number, depth: number): TestRun {
    const names: string[] = [];
    const targets: string[] = [];
    let at = start + 1;
    for (; at < parts.length && parts[at] !== "--"; at++) {
      const word = parts[at] as string;
      const equals = word.indexOf("=");
      if (NO_TASK_FLAGS.has(word)) return "none";
      // `cargo +nightly test`.
      if (word.startsWith("+")) continue;
      if (!isFlag(word)) names.push(word);
      else if (TARGET_FLAGS.has(word))
        while (parts[at + 1] !== undefined && !isFlag(parts[at + 1])) targets.push(parts[++at] as string);
      else if (equals !== -1 && TARGET_FLAGS.has(word.slice(0, equals)))
        for (const target of word.slice(equals + 1).split(",")) targets.push(target);
      else if (TASK_VALUE_FLAGS.has(word)) at += 1;
    }
    const first = names[0];
    if (first === "exec") return at < parts.length ? this.command(parts, at + 1, depth + 1, true) : "unknown";
    let tasks = names.filter((name) => name !== "run");
    // `nx run web:test`, `ng run web:test`, `vp run test`.
    const target = (names[1] ?? "").replace(/^[^:]*:(?=.)/, "");
    if (COMMAND_TOOLS.has(program)) tasks = first === "run" ? [target] : names.slice(0, 1);
    else if (program === "nx" && first === "run") tasks = [target];
    else if (program === "nx" && !["run-many", "affected"].includes(first ?? "")) tasks = names.slice(0, 1);
    else if (targets.length > 0) tasks = targets;
    if (tasks.some((task) => namesTestTask(task) || (program === "cargo" && task === "nextest"))) {
      return FILE_TASK_TOOLS.has(program) ? "maybe" : "runs";
    }
    const closed = TASK_TOOLS.has(program) || COMMAND_TOOLS.has(program);
    return closed && tasks.length > 0 && tasks.every((task) => PLAIN_TASKS.has(task)) ? "none" : "unknown";
  }

  /** The best of the commands `concurrently` is given (`"npm:lint" "vitest run"`). */
  private strings(list: readonly string[], depth: number): TestRun {
    let result: TestRun = "none";
    let value = false;
    for (const word of list) {
      const skip = value || isFlag(word);
      value = !value && CONCURRENTLY_VALUE_FLAGS.has(word);
      if (skip) continue;
      const script = /^(?:npm|pnpm|yarn|bun):(.+)$/.exec(word)?.[1];
      const run = script !== undefined ? this.listed([script], depth, true) : this.value(word, depth + 1);
      // Which failure counts depends on its options.
      result = best(result, run === "fails" ? "unknown" : run);
    }
    return result;
  }

  /** The best of the arguments of a server wrapper: a script name, a command, or an address, which runs nothing. */
  private served(list: readonly string[], depth: number, away: boolean): TestRun {
    let result: TestRun = "none";
    for (const word of list) {
      if (isFlag(word) || /^\d+$|^[a-z-]+:\/\/|^(?:localhost|[\d.]+)?:\d+/.test(word)) continue;
      const run = this.hooked(word, depth) ?? this.value(word, depth + 1, away);
      result = best(result, run === "fails" ? "unknown" : run);
    }
    return result;
  }

  /** One command from its word `start`. */
  private command(parts: readonly string[], start: number, depth: number, away = false): TestRun {
    if (depth > MAX_DEPTH) return "unknown";
    let at = start;
    const assignments = () => {
      while (ASSIGNMENT.test(parts[at] ?? "")) at += 1;
    };
    assignments();
    if (ENV_WORDS.has(parts[at] ?? "")) {
      at += 1;
      for (; isFlag(parts[at]); at++) if (parts[at] === "-u" || parts[at] === "--unset") at += 1;
      assignments();
      // `cross-env-shell "jest --ci"` takes the command as one word.
      if (parts[at]?.includes(" ") === true) return this.value(parts[at] as string, depth + 1, away);
    }
    const word = parts[at];
    if (word === undefined) return "none";
    if (isProjectFile(word)) return this.file(word);
    const program = programOf(word);
    const second = parts[at + 1];

    // A launcher runs the program after it.
    let next = -1;
    if (program === "npx" || program === "bunx" || program === "pnpx") next = at + 1;
    else if (program === "bun" && second === "x") next = at + 2;
    else if (PACKAGE_MANAGERS.has(program) && (second === "exec" || second === "dlx")) next = at + 2;
    else if (PYTHON_WRAPPERS.has(program) && second === "run") next = at + 2;
    if (next !== -1) {
      for (; isFlag(parts[next]); next++) {
        if (parts[next] === "-c" || parts[next] === "--call") return this.value(parts[next + 1] ?? "", depth + 1, away);
        if (parts[next] === "--help" || parts[next] === "--version") return "none";
        if (parts[next] === "-p" || parts[next] === "--package") next += 1;
      }
      return parts[next] === undefined ? "none" : this.command(parts, next, depth + 1, away);
    }

    if (PACKAGE_MANAGERS.has(program)) return this.packageManager(parts, at, depth, away);
    if (RUNNERS.has(program)) return this.runner(program, parts.slice(at + 1));
    if (NO_TESTS.has(program)) return "none";
    if (JS_RUNTIMES.has(program)) return this.runtime(parts, at, depth);
    if (program === "deno") {
      if (second === "test") return "runs";
      if (second === "run") return this.runtime(parts, at + 1, depth);
      if (second === "task") return parts.slice(at).some((item) => namesTestTask(item)) ? "maybe" : "unknown";
      return second === "lint" || second === "fmt" || second === "check" ? "none" : "unknown";
    }
    if (PYTHONS.has(program)) {
      const module = second === "-m" ? parts[at + 2] : undefined;
      if (module === "pytest" || module === "unittest") return this.runner(module, parts.slice(at + 3));
      return parts.slice(at + 1).some((item) => TEST_PATH.test(item)) ? "maybe" : "unknown";
    }
    if (SCRIPT_LISTS.has(program)) return this.listed(parts.slice(at + 1), depth);
    if (program === "nr") return second === undefined ? "unknown" : this.named(second, depth, ifPresentIn(parts));
    if (program === "concurrently" || program === "conc") return this.strings(parts.slice(at + 1), depth);
    if (SHELLS.has(program)) {
      const flags = parts.slice(at + 1);
      // `-o` takes the name of an option: `bash -eo pipefail -c "…"`.
      const end = flags.findIndex((flag, index) => !isFlag(flag) && !/^[-+][a-zA-Z]*o$/.test(flags[index - 1] ?? ""));
      const own = end === -1 ? flags : flags.slice(0, end);
      // `sh -n` reads the commands and runs none.
      if (own.some((flag) => /^-[a-zA-Z]*n/.test(flag))) return "none";
      if (own.some((flag) => /^-[a-zA-Z]*c$/.test(flag))) return this.value(flags[end] ?? "", depth + 1, away);
      if (end > 0) return this.file(flags[end] as string, flags.slice(end + 1));
      return second === undefined ? "unknown" : this.file(second);
    }
    if (SERVER_WRAPPERS.has(program)) return this.served(parts.slice(at + 1), depth, away);
    if (WRAPPERS.has(program)) return this.wrapped(parts, at, depth, away);
    if ([COMMAND_TOOLS, TASK_TOOLS, OPEN_TASK_TOOLS, FILE_TASK_TOOLS].some((tools) => tools.has(program))) {
      return this.tasks(program, parts, at, depth);
    }
    return TEST_PATH.test(word) || (second !== undefined && /^test(?::|$)/.test(second)) ? "maybe" : "unknown";
  }

  /**
   * The command inside a wrapper: the first word that is no flag, no number and no command of the wrapper itself. A word after
   * a flag may be the value of the flag or the command (`xvfb-run -a ng test`): it counts only when it runs tests.
   */
  private wrapped(parts: readonly string[], start: number, depth: number, away: boolean): TestRun {
    if (REPORT_ONLY.has(parts[start + 1] ?? "")) return "none";
    let flagged = false;
    let tried = 0;
    for (let at = start + 1; at < parts.length; at++) {
      const word = parts[at] as string;
      if (isFlag(word)) {
        flagged = word !== "--" && !word.includes("=");
        continue;
      }
      if (/^\d[\d.]*[smhd]?$/.test(word) || (at === start + 1 && WRAPPER_COMMANDS.has(word))) continue;
      const quoted = word.includes(" ");
      if (flagged || quoted) {
        flagged = false;
        // Each try reads the rest of the words, so only the first ones are tried.
        if (++tried > MAX_TRIES) return "unknown";
        const run = quoted ? this.value(word, depth + 1, away) : this.command(parts, at, depth + 1, away);
        if (run === "runs" || (quoted && run === "maybe")) return run;
        if (quoted && run === "none" && at === parts.length - 1) return run;
        continue;
      }
      return this.hooked(word, depth) ?? this.command(parts, at, depth + 1, away);
    }
    return "unknown";
  }
}

const ifPresentIn = (parts: readonly string[]): boolean => parts.includes("--if-present");

/** What a script value runs; `beside` says whether the `pre` or `post` script of a key runs tests. */
export interface TestRunReader {
  (value: string): TestRun;
  beside(key: string): boolean;
}

/**
 * A reader of the test scripts of one `package.json`: what a value runs, with the scripts of the same file it may run.
 * One reader is shared by all the scripts of a file, so each script it leads to is read once.
 */
export function testRunReader(scripts: ScriptLookup, first: ScriptLookup = scripts): TestRunReader {
  const reader = new Reader(scripts, first);
  return Object.assign((value: string) => reader.value(value, 0), {
    beside: (key: string) => reader.besideRuns(key, 0),
  });
}
