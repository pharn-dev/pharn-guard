import { PM_PLAIN_FLAGS, PM_VALUE_FLAG_EQUALS, PM_VALUE_FLAGS } from "./packageManagerFlags.js";
import { commandWords, splitScript } from "./scriptCommands.js";

/**
 * Whether a `package.json` test script still starts a test run (TI10). The other TI10 kinds look for what a script
 * gained (`|| true`, a filter); this one asks what is left of it when the runner itself is replaced, as in
 * `"test": "vitest run"` to `"test": "tsc --noEmit"`.
 *
 * Every command is placed on this scale, and a script is as good as its best command:
 *
 * - `runs`: a known test runner, or a tool told to run a test task (`turbo run test`).
 * - `maybe`: it says it tests, but nothing here can tell (`node test/index.js`, `make test`, a run under a condition).
 * - `fails`: it always ends in `exit 1`, so it cannot pass (the script `npm init` writes).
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

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/).filter((word) => word !== ""));

/** Programs that run tests, whatever their arguments, except `NO_RUN_FLAGS` and `NO_RUN_COMMANDS`. */
const RUNNERS = words(`
  vitest jest jest-cli mocha _mocha ava tap tape uvu jasmine karma playwright playwright-test cypress pytest tox nox borp
  qunit wtr web-test-runner rstest exodus-test vows nightwatch wdio testcafe cucumber-js lab mochify airtap ospec zora pta
  jasmine-browser-runner test-storybook bats phpunit rspec tman
`);

/** Runners that need one of these words to run tests: `playwright install` runs none. */
const RUNNER_COMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["playwright", words("test")],
  ["cypress", words("run run-ct")],
  ["karma", words("start run")],
]);
/** Words after a runner that make it run no test. */
const NO_RUN_COMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["vitest", words("list init")],
  ["wdio", words("config install repl")],
]);
/** Flags that make a runner print something and run no test. */
const NO_RUN_FLAGS = words(`
  --version --help --list --listTests --showConfig --clearCache --init --dry-run --collect-only --collectonly --co
`);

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

/** Tools that run named tasks: they run tests when a word names a test task, and none when every task is a `PLAIN_TASK`. */
const TASK_TOOLS = words(`
  turbo nx lerna lage moon wireit ng react-scripts vue-cli-service craco wp-scripts ember aegir tsdx vp next nuxt nuxi
  hardhat nps gulp grunt kcd-scripts ts-scripts cargo go dotnet gradle gradlew mvn
`);
/** Tools whose tasks are written in a file this check does not read: a test task there is only a `maybe`. */
const FILE_TASK_TOOLS = words("make just task rake cake");
const PLAIN_TASKS = words("build lint typecheck type-check check-types types tsc format fmt dev start serve generate");
/** A word that names a test task: `test`, `test:unit`, `-t=test`, `--target=test`, `web:test`. */
const TEST_TASK = /(?:^|[:=,])tests?(?:[:,_-]|$)/;
/** A `test:` name that says it checks something else than behaviour: `test:format`, `test:types`, `test:lint:css`. */
const CHECK_NAME =
  /(?:^|[:=,])tests?[:_-](?:types?|typings|typecheck|type-check|typescript|tsc?|format|fmt|prettier|lint|eslint|oxlint|style|knip|size|build|exports|publint|attw|sherif|docs?|spelling|licen[cs]es)(?:[:,_-]|$)/;

/** Whether a script or task name says that it checks types, format, lint and the like, and so runs no tests by name. */
export const namesOtherCheck = (name: string): boolean => CHECK_NAME.test(name);
/** Whether a word names a test task; `--targets=test:lib,test:types` names one, `test:types` alone does not. */
const namesTestTask = (word: string): boolean =>
  word.split(/[,=]/).some((part) => TEST_TASK.test(part) && !namesOtherCheck(part));

/** Programs that run the command after their own arguments. */
const WRAPPERS = words(`
  c8 nyc istanbul dotenv dotenvx dotenv-run-script env-cmd xvfb-run op doppler infisical nice wait-on if-node-version
  start-server-and-test start-test server-test
`);
/** Words after a coverage wrapper that only report. */
const REPORT_ONLY = words("report check-coverage merge");

const JS_RUNTIMES = words("node tsx ts-node ts-node-esm babel-node nodemon electron jiti");
/** Runtime flags with which the file named on the command line is not simply run. */
const EVAL_FLAGS = words("-e --eval -p --print -pe -c --check -v --version -h --help");
/** A path or a file name that says it tests: `test/index.js`, `scripts/run-tests.sh`, `e2e.mjs`. */
const TEST_PATH = /(?:^|[/._-])(?:tests?|specs?|e2e)(?:[/._-]|$)/i;

const SCRIPT_LISTS = words("run-s run-p npm-run-all npm-run-all2");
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
const PREFIX_WORDS = words("! { time exec command");
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_WORDS = words("env cross-env cross-env-shell");

/** A program by its last path segment, without a version (`vitest@4`) or a script extension. */
function programOf(word: string): string {
  const name = word.slice(word.lastIndexOf("/") + 1);
  const at = name.indexOf("@", 1);
  return (at === -1 ? name : name.slice(0, at)).replace(/\.(?:[cm]?js|cmd|exe)$/, "");
}

/**
 * Whether a program is a file of the project: a path outside `node_modules` and the system's `bin` directories. Its
 * name says nothing sure then: `scripts/test` is no shell `test`, and `./vitest` may be any script.
 */
const isProjectFile = (word: string): boolean =>
  word.includes("/") && !word.includes("node_modules/") && !/^\/(?:usr\/)?(?:local\/)?bin\//.test(word);

const isFlag = (word: string | undefined): boolean => word?.startsWith("-") === true;

class Reader {
  private readonly patterns = new Map<string, TestRun>();
  private readonly memo = new Map<string, TestRun>();
  private readonly open = new Set<string>();
  /** Whether a script that runs itself has no way to stop, by its text. */
  private readonly endless = new Map<string, boolean>();

  /** `first` holds the first copy of each repeated script, the one `node --run` reads; npm and pnpm read the last. */
  constructor(
    private readonly scripts: ScriptLookup,
    private readonly first: ScriptLookup,
  ) {}

  /** A whole script value, or the string of an `sh -c`. `away` is true when it runs in another directory. */
  value(text: string, depth: number, away = false): TestRun {
    if (depth > MAX_DEPTH) return "unknown";
    let result: TestRun = "none";
    let before = { run: "none" as TestRun, tested: false, failed: false };
    let elsewhere = away;
    let failing = false;
    let straight = true;
    for (const { command, after } of splitScript(text).steps) {
      const parts = commandWords(command);
      let at = 0;
      let condition = false;
      for (; PREFIX_WORDS.has(parts[at] ?? "") || CONDITION_WORDS.has(parts[at] ?? ""); at++) {
        condition ||= CONDITION_WORDS.has(parts[at] as string);
      }
      let run = this.command(parts, at, depth, elsewhere);
      if (condition && run === "runs") run = "maybe";
      // After `||` a command runs only when the one before it fails. A type check that passes leaves the tests out
      // (`tsc || vitest run`); after a condition or an unknown command they may run, and after `false` they do.
      if (after === "||" && !before.failed && RANK[run] > RANK.unknown && RANK[before.run] < RANK.maybe) {
        run = before.run === "none" && !before.tested ? "none" : "maybe";
      }
      const program = parts[at] ?? "";
      straight &&= after === "" || after === "&&" || after === ";" || after === "\n";
      failing = !condition && (program === "false" || (program === "exit" && /^0*[1-9]/.test(parts[at + 1] ?? "")));
      // After a `cd` a script name is one of another `package.json`.
      if (program === "cd" || program === "pushd") elsewhere = true;
      before = {
        run,
        tested: program === "[" || program === "[[" || program === "test",
        failed: !condition && program === "false",
      };
      result = best(result, run);
    }
    return failing && straight ? best(result, "fails") : result;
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
    const beside = [`pre${name}`, `post${name}`].some((hook) => this.script(hook, depth) === "runs");
    return beside ? "maybe" : run;
  }

  /** A script named by `npm run <name>` and the like. */
  private named(name: string, depth: number, ifPresent: boolean): TestRun {
    const run = this.hooked(name, depth);
    if (run !== undefined) return run;
    if (this.scripts === null) return /^test(?::|$)/.test(name) && !namesOtherCheck(name) ? "runs" : "unknown";
    // A missing script fails the run, unless it is asked for only if present.
    return ifPresent ? "none" : "maybe";
  }

  /** The names an `npm-run-all` takes: each a script or a `test:*` pattern. In `concurrently` a `*` is any text. */
  private listed(names: readonly string[], depth: number, anyText = false): TestRun {
    let result: TestRun = "none";
    for (const word of names) {
      if (word === "--") break;
      if (isFlag(word)) continue;
      const name = word.split(" ")[0] as string;
      const plain = /^[\w:./@-]+$/.test(name);
      result = best(result, plain ? this.named(name, depth, false) : this.pattern(name, depth, anyText));
    }
    return result;
  }

  /**
   * The best of the scripts a pattern names. Only one star is read: `*` is one part of a name between colons, `**` as a
   * whole part any number of them. Any other pattern is not known; one that names no script fails the run.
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
    this.patterns.set(key, result ?? "maybe");
    return result ?? "maybe";
  }

  private packageManager(parts: readonly string[], start: number, depth: number, away: boolean): TestRun {
    const manager = programOf(parts[start] as string);
    let at = start + 1;
    let elsewhere = away;
    for (; ; at++) {
      const word = parts[at] ?? "";
      if (PM_VALUE_FLAGS.has(word)) at += 1;
      else if (!PM_PLAIN_FLAGS.has(word) && !PM_VALUE_FLAG_EQUALS.test(word)) {
        if (!isFlag(word)) break;
        continue;
      }
      elsewhere ||= word !== "--if-present";
    }
    const first = parts[at];
    if (first === undefined) return manager === "npm" ? "none" : "unknown";
    const ifPresent = parts.includes("--if-present");
    // npm takes its workspace flags after the script name too (`npm run lint --workspaces`).
    for (const word of parts.slice(at)) {
      if (word === "--") break;
      if (word !== "--if-present" && (PM_PLAIN_FLAGS.has(word) || PM_VALUE_FLAGS.has(word))) elsewhere = true;
      if (PM_VALUE_FLAG_EQUALS.test(word)) elsewhere = true;
    }
    if (elsewhere && !["run", "run-script", "test", "t", "tst"].includes(first) && PM_COMMANDS.has(first))
      return "none";
    if (first === "workspace" || first === "workspaces" || elsewhere) {
      return parts.slice(at).some((word) => namesTestTask(word)) ? "runs" : "unknown";
    }
    if (first === "run" || first === "run-script") {
      at += 1;
      while (isFlag(parts[at])) at += 1;
      const name = parts[at];
      if (name === undefined) return "none";
      if (manager === "bun" && this.scripts?.has(name) !== true && /[./]/.test(name)) return this.file(name);
      return this.named(name, depth, ifPresent);
    }
    if (manager === "bun") return first === "test" ? "runs" : this.file(first);
    if (first === "test" || (manager === "npm" && (first === "t" || first === "tst"))) {
      return this.named("test", depth, ifPresent);
    }
    if (PM_COMMANDS.has(first)) return "none";
    if (manager === "npm") return "unknown";
    // `pnpm <name>` and `yarn <name>` run a script of that name, else a program.
    return this.hooked(first, depth) ?? this.command(parts, at, depth + 1, away);
  }

  /** A file a JS runtime or a shell is given. */
  private file(path: string): TestRun {
    const name = path.replace(/^npm:/, "");
    const runner = name.split("/").some((segment) => RUNNERS.has(programOf(segment)));
    if (name !== path || name.includes("node_modules/")) {
      if (runner) return "runs";
      if (NO_TESTS.has(programOf(name))) return "none";
    }
    if (runner) return "maybe";
    return TEST_PATH.test(path) ? "maybe" : "unknown";
  }

  private runtime(parts: readonly string[], start: number, depth: number): TestRun {
    const rest = parts.slice(start + 1);
    if (rest.some((word) => EVAL_FLAGS.has(word))) return "unknown";
    if (rest.some((word) => word === "--test")) return "runs";
    const run = rest.indexOf("--run");
    if (run !== -1 && rest[run + 1] !== undefined) {
      // `node --run` reads the first copy of a repeated script and runs no hooks. A missing script fails it.
      const name = rest[run + 1] as string;
      return this.first === null ? this.named(name, depth, false) : (this.script(name, depth, this.first) ?? "maybe");
    }
    // An installed program is what it is, whatever its arguments are named.
    const installed = rest.find((word) => !isFlag(word) && word.includes("node_modules/"));
    if (installed !== undefined) return this.file(installed);
    let result: TestRun = "unknown";
    for (const word of rest) if (!isFlag(word)) result = best(result, this.file(word));
    return result;
  }

  /** The best of the commands a tool is given as words of its own (`concurrently "npm:lint" "vitest run"`). */
  private strings(list: readonly string[], depth: number): TestRun {
    let result: TestRun = "none";
    for (const word of list) {
      if (isFlag(word)) continue;
      const script = /^(?:npm|pnpm|yarn|bun):(.+)$/.exec(word)?.[1];
      if (script !== undefined) result = best(result, this.listed([script], depth, true));
      else result = best(result, this.hooked(word, depth) ?? this.value(word, depth + 1));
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
      assignments();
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
        if (parts[next] === "-p" || parts[next] === "--package") next += 1;
      }
      return parts[next] === undefined ? "none" : this.command(parts, next, depth + 1, away);
    }

    if (PACKAGE_MANAGERS.has(program)) return this.packageManager(parts, at, depth, away);
    if (RUNNERS.has(program)) {
      const rest = parts.slice(at + 1);
      if (rest.some((item) => NO_RUN_FLAGS.has(item))) return "none";
      const needs = RUNNER_COMMANDS.get(program);
      if (needs !== undefined) return rest.some((item) => needs.has(item)) ? "runs" : "none";
      return NO_RUN_COMMANDS.get(program)?.has(second ?? "") === true ? "none" : "runs";
    }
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
      if (module === "pytest" || module === "unittest") return "runs";
      return parts.slice(at + 1).some((item) => TEST_PATH.test(item)) ? "maybe" : "unknown";
    }
    if (SCRIPT_LISTS.has(program)) return this.listed(parts.slice(at + 1), depth);
    if (program === "nr") return second === undefined ? "unknown" : this.named(second, depth, ifPresentIn(parts));
    if (program === "concurrently" || program === "conc") return this.strings(parts.slice(at + 1), depth);
    if (SHELLS.has(program)) {
      const string = parts.indexOf("-c", at);
      if (string !== -1) return this.value(parts[string + 1] ?? "", depth + 1, away);
      return second === undefined ? "unknown" : this.file(second);
    }
    if (WRAPPERS.has(program)) return this.wrapped(parts, at, depth, away);
    if (TASK_TOOLS.has(program) || FILE_TASK_TOOLS.has(program)) {
      const tasks = parts.slice(at + 1);
      if (tasks.some((item) => namesTestTask(item))) return TASK_TOOLS.has(program) ? "runs" : "maybe";
      const names = tasks.filter((item) => !isFlag(item) && item !== "run");
      return names.length > 0 && names.every((item) => PLAIN_TASKS.has(item)) ? "none" : "unknown";
    }
    return TEST_PATH.test(word) || (second !== undefined && /^test(?::|$)/.test(second)) ? "maybe" : "unknown";
  }

  /** The command inside a wrapper: from the first word that is a program or a script this reader knows. */
  private wrapped(parts: readonly string[], start: number, depth: number, away: boolean): TestRun {
    if (REPORT_ONLY.has(parts[start + 1] ?? "")) return "none";
    for (let at = start + 1; at < parts.length; at++) {
      const word = parts[at] as string;
      if (isFlag(word)) continue;
      const program = programOf(word);
      if (word.includes(" ")) {
        const run = this.value(word, depth + 1, away);
        if (run !== "unknown") return run;
      } else if (
        RUNNERS.has(program) ||
        PACKAGE_MANAGERS.has(program) ||
        JS_RUNTIMES.has(program) ||
        SCRIPT_LISTS.has(program) ||
        SHELLS.has(program) ||
        WRAPPERS.has(program) ||
        program === "npx" ||
        ENV_WORDS.has(word)
      ) {
        return this.command(parts, at, depth + 1, away);
      } else {
        const run = this.hooked(word, depth);
        if (run === "runs" || run === "maybe") return run;
      }
    }
    return "unknown";
  }
}

const ifPresentIn = (parts: readonly string[]): boolean => parts.includes("--if-present");

/**
 * A reader of the test scripts of one `package.json`: what a value runs, with the scripts of the same file it may run.
 * One reader is shared by all the scripts of a file, so each script it leads to is read once.
 */
export function testRunReader(scripts: ScriptLookup, first: ScriptLookup = scripts): (value: string) => TestRun {
  const reader = new Reader(scripts, first);
  return (value) => reader.value(value, 0);
}
