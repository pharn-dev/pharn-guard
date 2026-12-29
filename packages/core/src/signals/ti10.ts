import { BINARY_CHANGES_DETAIL } from "../binaryDetails.js";
import type { DiffFile } from "../diff/unified.js";
import type { TestIntegritySignal } from "../report.js";
import { deletedTestFiles, isTestFile } from "../testFiles.js";
import type { TestSourceSide, TestSources } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { carriesCoverage } from "./coverageScope.js";
import { capFindings, MAX_FINDINGS_PER_FILE } from "./findingCap.js";
import { type PackageScripts, readPackageScripts } from "./packageScripts.js";
import { splitScript } from "./scriptCommands.js";
import {
  executableStart,
  flagName,
  narrowsByPositionals,
  scriptStart,
  type TestFiles,
  testFilesOf,
} from "./scriptPositionals.js";
import { isPackageJsonFile } from "./signalFiles.js";
import { type ScriptCoverage, scriptCoverage, scriptCoverageNarrowed } from "./ti10Coverage.js";
import { PYTHON_SCRIPT_DETAIL, pythonScriptFindings } from "./ti10PythonScripts.js";
import { namesOtherCheck, type TestRun, testRunReader } from "./ti10TestRun.js";

/** The ways the value of a test script can be weakened, plus the removal of a script that runs with the tests. */
type Kind =
  | "or-true"
  | "echo"
  | "exit-0"
  | "pass-with-no-tests"
  | "path-filter"
  | "name-filter"
  | "status-lost"
  | "ignore-filter"
  | "hook-removed"
  | "coverage-narrowed"
  | "no-tests"
  | "runner-unknown";

/** One fixed sentence per kind. No script key, value or flag from the diff reaches a detail. */
const DETAILS: Readonly<Record<Kind, string>> = {
  "or-true": "A test script now ignores the exit status of a command, so it passes even when the tests fail.",
  echo: "A test script now prints a message in place of running the tests, or after a failing run, so it can pass without the tests passing.",
  "exit-0": "A test script now forces a successful exit status, so it passes whatever the tests do.",
  "pass-with-no-tests": "A test script now lets a run that finds no tests pass.",
  "path-filter":
    "A test script now limits the run to the test files matching a path pattern, so the other test files do not run.",
  "name-filter":
    "A test script now limits the run to the tests whose names match a pattern, so the other tests do not run.",
  "status-lost":
    "A test script now pipes a command's output or runs a command in the background, so its exit status is no longer the test run's.",
  "ignore-filter": "A test script now makes the run skip the test files matching a pattern, so those tests do not run.",
  "hook-removed": "A script that ran before or after the tests was removed, so its checks no longer run with them.",
  "coverage-narrowed":
    "A test script now narrows what coverage measures or no longer measures it, so changed code can be missing from the coverage report.",
  "no-tests":
    "A test script that ran tests before this change now runs only commands that run no test (such as a type check, a linter or a build), so it can pass without the tests.",
  "runner-unknown":
    "A test script that started a known test runner before this change now starts a command this check does not know as one, so the tests may no longer run with it.",
};

export interface TI10Options {
  /** Repo-relative tracked paths (`git ls-files`); empty means unknown. */
  repoFiles: readonly string[];
  mode: "block" | "warn";
  /**
   * The test sources. When both the base and the head text of a modified or renamed `package.json` are in them and parse
   * as JSON, the `scripts` objects are compared instead of the diff lines.
   */
  sources?: TestSources;
}

const isBlank = (c: string | undefined) => c === " " || c === "\t";

/** Reads a JSON string that starts at `start` (a double quote). Honours `\"` and `\\`. Null when it does not close. */
/** The one-character JSON escapes, by the character after the `\\`. */
const JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

function readString(text: string, start: number): { value: string; end: number } | null {
  let value = "";
  let i = start + 1;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === '"') return { value, end: i + 1 };
    if (c === "\\") {
      const next = text.charAt(i + 1);
      if (next === "") return null;
      // JSON's escapes, decoded as `JSON.parse` decodes them (CORE-1291, fifth review of #447); any other stays as written.
      const hex = next === "u" ? text.slice(i + 2, i + 6) : "";
      if (next === "u" && /^[0-9a-fA-F]{4}$/.test(hex)) {
        value += String.fromCharCode(Number.parseInt(hex, 16));
        i += 6;
        continue;
      }
      const simple = JSON_ESCAPES[next];
      value += simple ?? c + next;
      i += 2;
    } else {
      value += c;
      i += 1;
    }
  }
  return null;
}

/**
 * One `"key": "value"` pair on a line, any indentation, optional spaces around the colon, an optional trailing comma
 * and nothing else. Any other shape (a one-line object, a value continued on the next line) is not a script line.
 */
export function parseScriptLine(text: string): { key: string; value: string } | null {
  let i = 0;
  const skip = () => {
    while (isBlank(text[i])) i++;
  };
  skip();
  if (text[i] !== '"') return null;
  const key = readString(text, i);
  if (key === null) return null;
  i = key.end;
  skip();
  if (text[i] !== ":") return null;
  i++;
  skip();
  if (text[i] !== '"') return null;
  const value = readString(text, i);
  if (value === null) return null;
  i = value.end;
  skip();
  if (text[i] === ",") i++;
  skip();
  return i === text.length ? { key: key.value, value: value.value } : null;
}

/**
 * The flags TI10 names, by their camelCase name, each with the kind it gives. A word is compared by its `flagName`, so
 * the dashed spelling counts too (`--pass-with-no-tests` is `--passWithNoTests`, CORE-590). A `prefix` flag also
 * counts with a longer name (`--testPathPatterns`); the others count alone or with `=`.
 */
const NAMED_FLAGS: ReadonlyArray<{ name: string; kind: Kind; prefix: boolean }> = [
  { name: "--passWithNoTests", kind: "pass-with-no-tests", prefix: false },
  { name: "--testPathPattern", kind: "path-filter", prefix: true },
  { name: "--testNamePattern", kind: "name-filter", prefix: true },
  { name: "--exclude", kind: "ignore-filter", prefix: false },
  { name: "--testPathIgnorePatterns", kind: "ignore-filter", prefix: false },
];

/** Test runners by program name, for a single `&`: backgrounding one of these loses the run's status. */
const TEST_RUNNERS: ReadonlySet<string> = new Set([
  "vitest",
  "jest",
  "mocha",
  "ava",
  "tap",
  "uvu",
  "jasmine",
  "karma",
  "playwright",
  "cypress",
  "pytest",
]);

const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun"]);

/**
 * Whether the words of a command run tests: a word that names a runner above (by its last path segment, so
 * `./node_modules/.bin/vitest` counts), `node --test`, or a package manager running a script named `test` or
 * `test:<name>` (`npm test`, `pnpm run test:unit`).
 */
function runsTests(words: readonly string[]): boolean {
  const first = words[0] ?? "";
  return words.some(
    (word) =>
      TEST_RUNNERS.has(word.slice(word.lastIndexOf("/") + 1)) ||
      (first === "node" && word === "--test") ||
      (PACKAGE_MANAGERS.has(first) && /^test(?::\S+)?$/.test(word)),
  );
}

/**
 * Whether a command starts a test run: its program (`executableStart`: after `VAR=value` assignments and one launcher)
 * is a runner above by its last path segment, `node` with `--test`, or a package manager running a script named `test`
 * or `test:<name>`. Stricter than `runsTests`, which matches a runner name at any word: only this grants the pipe
 * exception, so a command that merely names a runner (`printf vitest`, `echo jest`) grants nothing.
 */
function startsTestRun(words: readonly string[]): boolean {
  const rest = words.slice(executableStart(words));
  const program = rest[0];
  if (program === undefined) return false;
  if (scriptStart(rest) >= 0) return true;
  const name = program.slice(program.lastIndexOf("/") + 1);
  return TEST_RUNNERS.has(name) || (name === "node" && rest.includes("--test"));
}

/** Whether a script runs mocha, where `-t` is `--timeout`, not a name filter. */
const RUNS_MOCHA = /(?:^|[\s/])mocha(?:\s|$)/;

/** Whether a script value runs mocha (TI08 reads it too: there `-u` is `--ui`, not a snapshot flag). */
export function runsMocha(value: string): boolean {
  return RUNS_MOCHA.test(value);
}

/** A backslash, held in a constant so that no source line of this file writes one right before a `u`. */
const BACKSLASH = "\\";

/**
 * The words that open or close a shell compound command, or turn the status of a run around. A value that holds one as
 * a whole word outside quotes gets no excused pipe, wherever it stands (`quoteModel`).
 */
const CONTROL_WORDS: ReadonlySet<string> = new Set([
  "!",
  "{",
  "}",
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "coproc",
]);

/** Where a `#` that follows one of these characters starts a word, so a comment. */
const COMMENT_BEFORE = new Set([" ", "\t", "\n", ";", "|", "&", "(", ")", "<", ">"]);

/** The characters that end a word outside quotes, for the control-word test. */
const WORD_BREAKS = new Set([" ", "\t", "\n", ";", "|", "&", "(", ")", "<", ">"]);

/**
 * Reads the quotes of a script value as a POSIX `sh` reads them, once, left to right. It gives null (read the value
 * without the quote model, with no excused pipe: the old reading) when the quotes do not balance, or when the value
 * holds a spelling in which a quote character may not be a quote for the shell: a backslash outside quotes, a backslash
 * followed by the letter u anywhere (on the diff-line reading a JSON escape other than the quote, the backslash and the
 * slash is kept as written, so a quote or a pipe spelled that way cannot be told from text), a `$` before a `'`, `(`, `{`
 * or `[` (outside quotes, and inside double quotes too), a backtick outside single quotes, a here-document (`<<`) or a
 * comment (a `#` that starts a word). Otherwise it gives `shellForms`: whether the value holds a round bracket outside
 * quotes or a control word as a whole unquoted word, which switch the excused pipe off but keep the reading of quotes.
 *
 * Two other readers group the quoted words of a script value in their own way and are not changed: the positional
 * reading (`scriptPositionals.ts`) and the coverage-flag reading (`ti10Coverage.ts`). So one value can read differently
 * there (`vitest run '--exclude=src/a.test.ts'` is a positional test file to the positional reading and the skip-files
 * flag to this scan).
 */
function quoteModel(value: string): { shellForms: boolean } | null {
  if (value.includes(`${BACKSLASH}u`)) return null;
  let quote = "";
  let shellForms = false;
  let bare = "";
  let begun = false;
  let quoted = false;
  const endWord = () => {
    if (begun && !quoted && CONTROL_WORDS.has(bare)) shellForms = true;
    bare = "";
    begun = false;
    quoted = false;
  };
  for (let i = 0; i < value.length; i++) {
    const c = value.charAt(i);
    const next = value.charAt(i + 1);
    const expands = c === "$" && (next === "(" || next === "{" || next === "[" || next === "'");
    if (quote === "'") {
      if (c === "'") quote = "";
    } else if (quote === '"') {
      if (c === BACKSLASH) i++;
      else if (c === "`" || expands) return null;
      else if (c === '"') quote = "";
    } else if (c === BACKSLASH || c === "`" || expands || (c === "<" && next === "<")) {
      return null;
    } else if (c === "#" && (i === 0 || COMMENT_BEFORE.has(value.charAt(i - 1)))) {
      return null;
    } else if (c === "'" || c === '"') {
      quote = c;
      begun = true;
      quoted = true;
    } else if (WORD_BREAKS.has(c)) {
      endWord();
      if (c === "(" || c === ")") shellForms = true;
    } else {
      bare += c;
      begun = true;
    }
  }
  if (quote !== "") return null;
  endWord();
  return { shellForms };
}

/**
 * The weakening kinds in the value of a test script, in two readings, `now` and `old`. The value is read left to
 * right: white space, `(` and `)` end a word, and the shell operators `;`, `|`, `||`, `&` and `&&` end a command. A
 * line feed (a decoded `\n` of a JSON string) ends a command like `;` when the command has a word, and is a line break
 * read as white space when it has none (after `&&`, `|`, `;` or at the start). A command position is the start of the
 * value, the text after `||` or `;`, and the text after a line feed (not after `&&`, which keeps the runner's status).
 * A single `|` loses the runner's status, because npm scripts run without `pipefail`, and is `status-lost`, with one
 * exception: a pipeline right after `&&` that follows a command that runs tests (reached from the start, `&&`, `;` or a
 * line feed), with no command that runs tests and no `xargs` word in it, no empty command, no `>|` or `|&`, and no round
 * bracket or control word outside quotes, in a list that does not end at a single `&`. `&&` keeps the run's status and
 * the pipe only joins the commands after it (`vitest run --coverage && cat coverage/lcov.info | coveralls`).
 *
 * Quotes are read as `sh` reads them (`quoteModel`): inside balanced quotes `|`, `&`, `;`, `(`, `)`, white space and a
 * line feed are part of the word, and a word is compared without its quotes (`'--exclude'` is the flag `--exclude`). The
 * quote reading is off, so every `|` counts and the words keep their quotes, when the quotes do not balance, or the value
 * holds a backslash outside quotes, a backslash followed by u, a `$` before a `'`, a `$(`, `${`, `$[` or a backtick
 * outside single quotes, a here-document or a comment. `old` is that reading always, as before the quote model. `now` is
 * the quote reading plus the kinds the old reading finds in quoted text that the quote reading would not: a named flag
 * at any word, and an `echo`, `true`, `:` or `exit 0` at the start or after `||`.
 *
 * A single `&` is `status-lost` when the command before it runs tests (`vitest run & wait`) or when it ends the script
 * (`vitest run &`); a server started in the background before the run (`start-server & vitest run`) keeps the run's
 * status and gives nothing. An `&` right after `>` or `<` (`2>&1`, `>&2`) is a redirection; an `&` before `>` (`&>log`)
 * is a single `&`, which `sh` reads as a background run. An `echo` counts only when the script's exit status can be its
 * own: it is not followed by `&&`, `|`, `&` or `;` (so `echo start && vitest run` is a banner, not a weakening). `true`
 * or `:` after `||` or `;` ignores the status before it; at the start, with nothing after it or only `||`, it is the
 * whole status (`"test": "true"`), read as `exit 0`. `-t` is a name filter except in a script that runs mocha (tested
 * on the raw value). The flags of `NAMED_FLAGS` give their kind in either spelling: `--exclude` and
 * `--testPathIgnorePatterns` (alone or with `=`) are `ignore-filter`, and so is `--test-path-ignore-patterns=cart`. The
 * scan is one pass, linear in the value. It reads no positional argument; `kindsOf` adds the `path-filter` of a
 * positional test file or directory beside it.
 */
function scanKinds(value: string): KindReadings {
  const old = scan(value, null);
  const model = quoteModel(value);
  const now = model === null ? new Set(old.kinds) : scan(value, model).kinds;
  for (const kind of old.kept) now.add(kind);
  return { now, old: old.kinds };
}

/** The kinds of a value under the quote reading (`now`) and under the reading without quotes (`old`). */
interface KindReadings {
  now: Set<Kind>;
  old: Set<Kind>;
}

/**
 * One scan of a value. With `model` null this is the old reading (no quote model, every single `|` counts) and `kept`
 * collects the kinds the quote reading adds back from it. With a model the quotes are read and one pipeline shape is
 * excused (`scanKinds`).
 */
function scan(value: string, model: { shellForms: boolean } | null): { kinds: Set<Kind>; kept: Set<Kind> } {
  const found = new Set<Kind>();
  const kept = new Set<Kind>();
  const mocha = RUNS_MOCHA.test(value);
  const excusable = model !== null && !model.shellForms;
  let operator = "";
  let words: string[] = [];
  let word = "";
  let quote = "";
  let lastTestReached = false;
  let pipelineExcusable = false;
  let pipelinePiped = false;
  let listExcused = false;

  const endWord = () => {
    if (word !== "") words.push(word);
    word = "";
  };
  const endCommand = (next: string) => {
    endWord();
    const tests = runsTests(words);
    const xargs = words.some((w) => w.slice(w.lastIndexOf("/") + 1) === "xargs");
    // The old reading keeps the named flags at any word, and an echo, true, `:` or `exit 0` at the start or after `||`.
    const give = (kind: Kind, keep: boolean) => {
      found.add(kind);
      if (keep && model === null) kept.add(kind);
    };
    const fromStartOrOr = operator === "" || operator === "||";
    const atCommandPosition = fromStartOrOr || operator === ";";
    if (atCommandPosition && words[0] === "echo" && (next === "" || next === "||")) give("echo", fromStartOrOr);
    if (atCommandPosition && words[0] === "exit" && words[1] === "0") give("exit-0", fromStartOrOr);
    // A lone `true` or `:` as the whole script, or before `||`, is the script's status: nothing runs the tests.
    const noop = words.length === 1 && (words[0] === "true" || words[0] === ":");
    if (operator === "" && noop && (next === "" || next === "||")) give("exit-0", true);
    if ((operator === "||" || operator === ";") && noop) give("or-true", operator === "||");
    for (const token of words) {
      if (token === "-t" && !mocha) found.add("name-filter");
      const name = flagName(token);
      for (const flag of NAMED_FLAGS) {
        if (name === flag.name || (flag.prefix && name.startsWith(flag.name))) give(flag.kind, true);
      }
    }
    // A pipeline right after `&&` that follows a test run reached from the start, `&&`, `;` or a line feed keeps the run's
    // status. Each command of it is judged once; its pipes count unless the whole pipeline and its list qualify.
    if (operator !== "|") {
      pipelineExcusable = excusable && operator === "&&" && lastTestReached;
      pipelinePiped = false;
    }
    pipelineExcusable &&= words.length > 0 && !tests && !xargs;
    if (next === "|") {
      pipelinePiped = true;
    } else if (pipelinePiped) {
      if (pipelineExcusable && next !== "&") listExcused = true;
      else found.add("status-lost");
    }
    // The list that holds an excused pipeline is sent to the background by a single `&`, the test run included.
    if (next === "&" && listExcused) found.add("status-lost");
    if (next === "&" || next === ";" || next === "") listExcused = false;
    // A single `&` after the test run backgrounds it: the script's status is then the next command's, not the run's.
    // A server or other helper started in the background before the run keeps the run's status.
    if (next === "&" && tests) found.add("status-lost");
    // Only a command whose program starts the test run grants the exception; `tests` stays the liberal reading above.
    lastTestReached = startsTestRun(words) && (operator === "" || operator === "&&" || operator === ";");
    words = [];
  };

  for (let i = 0; i < value.length; i++) {
    const c = value.charAt(i);
    if (model !== null && quote === "'") {
      if (c === "'") quote = "";
      else word += c;
      continue;
    }
    if (model !== null && quote === '"') {
      if (c === '"') {
        quote = "";
      } else if (c === BACKSLASH) {
        const escaped = value.charAt(i + 1);
        if (escaped === '"' || escaped === BACKSLASH || escaped === "$" || escaped === "`") word += escaped;
        else if (escaped !== "\n") word += c + escaped;
        i++;
      } else {
        word += c;
      }
      continue;
    }
    if (model !== null && (c === "'" || c === '"')) {
      quote = c;
      continue;
    }
    const redirection = c === "&" && (value.charAt(i - 1) === ">" || value.charAt(i - 1) === "<");
    if (c === ";" || c === "|" || (c === "&" && !redirection)) {
      let op = c;
      if ((c === "|" || c === "&") && value.charAt(i + 1) === c) {
        op = c + c;
        i++;
      } else if (c === "|" && (!excusable || value.charAt(i - 1) === ">" || value.charAt(i + 1) === "&")) {
        found.add("status-lost");
      }
      endCommand(op);
      operator = op;
    } else if (c === "\n") {
      // A line feed ends a command that has a word, like `;`; after an operator or at the start it is a line break.
      if (word !== "" || words.length > 0) {
        endCommand(";");
        operator = ";";
      }
    } else if (isBlank(c) || c === "(" || c === ")") {
      endWord();
    } else {
      word += c;
    }
  }
  // A script that ends with a single `&` backgrounds its last command and exits 0 at once, whatever that command is.
  if (operator === "&" && word === "" && words.length === 0) found.add("status-lost");
  endCommand("");
  return { kinds: found, kept };
}

/**
 * The kinds of a script value in both readings: those of `scanKinds`, plus `path-filter` when `positional` is true and
 * the runner commands of the value name only some of the tracked test files (a positional test file or directory,
 * CORE-621). `positional` is false for a script that has no base value: a new key gives no positional finding.
 */
function kindsOf(value: string, tests: TestFiles, positional: boolean): KindReadings {
  const found = scanKinds(value);
  if (positional && narrowsByPositionals(value, tests)) {
    found.now.add("path-filter");
    found.old.add("path-filter");
  }
  return found;
}

/** The kinds that already say a script reports success with no test run, so `lostRun` adds nothing to them. */
const STATUS_KINDS: readonly Kind[] = ["or-true", "echo", "exit-0", "status-lost"];

/**
 * What a test script lost when the command that ran the tests was replaced (`ti10TestRun.ts`): `no-tests` when it ran
 * tests at base and now runs nothing that does, `runner-unknown` when it started a known runner and now starts nothing
 * this check knows as one. A base that no reading shows to run tests gives nothing.
 */
function lostRun(base: TestRun, head: TestRun): Kind | null {
  if (base !== "runs" && base !== "maybe") return null;
  if (head === "none") return "no-tests";
  return base === "runs" && (head === "maybe" || head === "unknown") ? "runner-unknown" : null;
}

/** A kind at a line. `unsure` lowers it to a warning, whatever the mode. */
interface Finding {
  line: number | null;
  kind: Kind;
  unsure?: boolean;
}

/**
 * A lost run as a finding: sure only for a script that said it tests, not for a `test:types` or a `test:lint`. A base that
 * only may have run tests (`node test/index.js`) is sure enough for the `test` script itself, not for a `test:server`.
 */
const lostRunFinding = (line: number | null, kind: Kind, key: string, base: TestRun): Finding => ({
  line,
  kind,
  unsure: kind === "runner-unknown" || namesOtherCheck(key) || (base === "maybe" && key !== "test"),
});

const NO_KINDS = (): KindReadings => ({ now: new Set(), old: new Set() });

/**
 * Whether a kind of the head value is reported over its base: it is in the head's quote reading and either the base's
 * quote reading lacks it, or the head's old reading has it and the base's old reading lacks it (so no signal today's
 * comparison gives is lost for another reason than the pipe exception and the quote reading of the head value).
 */
function reported(kind: Kind, head: KindReadings, base: KindReadings): boolean {
  return head.now.has(kind) && (!base.now.has(kind) || (head.old.has(kind) && !base.old.has(kind)));
}

/**
 * TI10, a test script in `package.json` weakened. In a modified or renamed `package.json` (root or nested), a test
 * script is one whose key starts with `test`. A test script gives one signal per weakening kind in its value, at its
 * line in the new file, unless the same key already had that kind at base: `||` before `true`, `echo` or `exit 0` as a
 * command (at the start, after `||`, after `;` or after a line feed), `--passWithNoTests`, `--testPathPattern`, `-t` or
 * `--testNamePattern`, a single `|` outside the excused pipeline (a pipeline right after `&&` that follows the test
 * run, such as a coverage upload), a single `&` after the test run or at the end (the exit status is no longer the
 * runner's), and `--exclude` or `--testPathIgnorePatterns`, each named flag in its dashed spelling too
 * (`--pass-with-no-tests`). A positional test file or directory after a listed runner (`vitest run src/one.test.ts`,
 * `jest src/cart`) is a `path-filter` when the script's runner commands together name fewer than all the tracked test
 * files and the script was present at base (or had a removed line, in the diff-line reading); a kept full run, a glob
 * and a pattern that names no tracked test excuse or give nothing (`scriptPositionals.ts`). A `pretest` or `posttest`
 * script removed is a signal at its old line. A test script that carried coverage flags at base and now narrows what
 * coverage measures or no longer switches coverage on is a `coverage-narrowed` signal (`ti10Coverage.ts`); in the
 * diff-line reading a removed key is compared with at most 16 distinct removed values, and past that it reports. The
 * base value is read by the same rules as the head value, in both readings (`reported`): a pipe that is excused or
 * quoted at base accounts for no pipe at head, and a flag that only the quote reading finds at base (`'--exclude'`)
 * accounts for that flag at head only when the head writes it in quotes too.
 *
 * A test script that ran tests at base and now runs none, because the runner was replaced (`vitest run` to `tsc --noEmit`),
 * is `no-tests`; one that now starts a command this check does not know is `runner-unknown`, always a warning
 * (`ti10TestRun.ts`).
 *
 * When `options.sources` holds both the base text and the head text of the file and both parse as JSON, the `scripts`
 * objects are compared, so the layout of the file does not matter. Otherwise (no sources, a side unavailable, a text
 * dropped, or not JSON) the added and removed diff lines are read, where a script line is one `"key": "value"` pair
 * and the diff needs its kept hunks. `--passWithNoTests` gives nothing when the tracked files hold no test file and the
 * diff deletes none. The severity is the mode; at most 20 per file (`capFindings`), on the lowest line numbers. No script key or value
 * reaches a signal: every detail is one fixed sentence.
 *
 * A `package.json` that git shows as binary (a `-diff` or `binary` attribute, or non-text content; CORE-50) has no diff
 * line to read. It is judged from the sources when both texts read as JSON, exactly as a text diff is; otherwise it is
 * one signal at the mode's severity, with line null and a fixed sentence. Equal `scripts` objects give nothing.
 *
 * A changed `pyproject.toml` that adds or repoints a console script named like a Python test runner is one signal too
 * (`ti10PythonScripts.ts`).
 */
export function detectTI10(diff: readonly DiffFile[], options: TI10Options): TestIntegritySignal[] {
  const noTestFiles =
    options.repoFiles.length > 0 &&
    !options.repoFiles.some((path) => isTestFile(path)) &&
    deletedTestFiles(diff).length === 0;

  // The tracked test files, built once and only when a package.json entry is read.
  let tests: TestFiles | undefined;
  const testFiles = (): TestFiles => {
    tests ??= testFilesOf(options.repoFiles);
    return tests;
  };

  const signals: TestIntegritySignal[] = [];
  for (const file of diff) {
    if (!isPackageJsonFile(file.path)) continue;
    if (file.status !== "modified" && file.status !== "renamed") continue;

    const found: Finding[] = [];
    const scripts = options.sources === undefined ? null : scriptsOf(options.sources, file);
    if (scripts !== null) {
      found.push(...scriptsObjectFindings(scripts.base, scripts.head, noTestFiles, testFiles()));
    } else if (file.binary === true) {
      // Git shows the file as binary, so the diff has no line to read: one fixed finding (CORE-50).
      signals.push({ id: "TI10", severity: options.mode, path: file.path, line: null, detail: BINARY_CHANGES_DETAIL });
      continue;
    } else if (file.hunks !== undefined) {
      found.push(...diffLineFindings(file.hunks, noTestFiles, testFiles()));
    } else {
      continue;
    }

    // In line and detail order, so that of two findings on one line the cap keeps the one with the first detail.
    found.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || byCodeUnit(DETAILS[a.kind], DETAILS[b.kind]));
    for (const { line, kind, unsure } of found) {
      // With no tracked test file by name, the tests this script ran may be gone for a reason the check cannot see.
      const warns = unsure === true || (kind === "no-tests" && noTestFiles);
      const severity = warns ? "warn" : options.mode;
      signals.push({ id: "TI10", severity, path: file.path, line, detail: DETAILS[kind] });
    }
  }
  for (const { path, line } of pythonScriptFindings(diff, options.sources)) {
    signals.push({ id: "TI10", severity: options.mode, path, line, detail: PYTHON_SCRIPT_DETAIL });
  }
  // A finding at the mode's level is kept first, so warnings never push it out; then one without a line, then the lowest
  // lines.
  const rank = (signal: TestIntegritySignal) =>
    (signal.severity === options.mode ? 0 : 2) + (signal.line === null ? 0 : 1);
  return capFindings(signals, MAX_FINDINGS_PER_FILE, rank).kept.sort(
    (a, b) => byCodeUnit(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || byCodeUnit(a.detail, b.detail),
  );
}

const textOf = (side: TestSourceSide, path: string): string | null =>
  "unavailable" in side ? null : (side.files.find((entry) => entry.path === path)?.text ?? null);

/** The `scripts` of the base and the head text of a diff entry, or null when either is not in the sources or not JSON. */
function scriptsOf(sources: TestSources, file: DiffFile): { base: PackageScripts; head: PackageScripts } | null {
  const baseText = textOf(sources.base, file.oldPath);
  const headText = textOf(sources.head, file.path);
  if (baseText === null || headText === null) return null;
  const base = readPackageScripts(baseText);
  const head = readPackageScripts(headText);
  return base === null || head === null ? null : { base, head };
}

/** One string copy of a script key: its value and its 1-based line, null when the line scan did not find it. */
interface ScriptCopy {
  value: string;
  line: number | null;
}

/**
 * Every string copy of `key` in source order: the copies the line scan recorded, and the value `JSON.parse` keeps (the
 * last copy) when the scan did not record it, so a key the scan missed is still judged, at a null line.
 */
function copiesOf(scripts: PackageScripts, key: string): ScriptCopy[] {
  const copies: ScriptCopy[] = [...(scripts.entries.get(key) ?? [])];
  const last = scripts.values.get(key);
  if (last !== undefined && copies[copies.length - 1]?.value !== last) {
    copies.push({ value: last, line: scripts.lines.get(key) ?? null });
  }
  return copies;
}

/** The first copy of each script, the one `node --run` reads. */
const firstCopies = ({ entries }: PackageScripts): ReadonlyMap<string, string> =>
  new Map([...entries].map(([key, copies]) => [key, copies[0]?.value ?? ""]));

/** The commands of a hook that check nothing (`exit`, `exit 0`, `exit 00`, …): npm runs an empty hook as a no-op too. */
const NOOP_HOOK = /^(?:|true|:|exit(?: 0+)?)$/;
/** The programs that only print: a hook made of them checks nothing. */
const PRINT_ONLY: ReadonlySet<string> = new Set(["echo", "printf"]);
/** The kinds that make a hook's failure invisible, as they do a test script's (`scanKinds`). */
const HOOK_WEAKENING: readonly Kind[] = ["or-true", "echo", "exit-0", "status-lost"];

/** The commands of a script (`splitScript`). A rough reading for hooks only. */
function hookCommands(value: string): string[] {
  return splitScript(value).commands;
}

/**
 * Whether a hook value runs nothing: absent, not a string (`null` and the like, which `values` leaves out), or only
 * commands that check nothing (`NOOP_HOOKS`, and `echo` or `printf` with any words), however spelled with `;`,
 * blanks or a `#` comment (CORE-1291, second and third review of #447).
 */
function isNoopHook(value: string | undefined): boolean {
  if (value === undefined) return true;
  return hookCommands(value).every(
    (command) => NOOP_HOOK.test(command) || PRINT_ONLY.has(command.split(" ")[0] as string),
  );
}

/** Whether a hook's head value can no longer fail where its base value could: a `HOOK_WEAKENING` kind it gained. */
function hookWeakened(base: string, head: string): boolean {
  const before = scanKinds(base);
  const now = scanKinds(head);
  return HOOK_WEAKENING.some((kind) => reported(kind, now, before));
}

/**
 * Whether every command of a base hook is now a command of the head `test` script, which joins its commands by `&&`
 * alone: the check moved into the script it ran before or after, and its failure still fails the run, as
 * `"test": "pnpm lint && vitest run"` holds a removed `"pretest": "pnpm lint"`. A `test` script with `;`, `||`, `|`,
 * `&`, a line feed or a substitution outside quotes never counts as holding a moved hook, and neither does a hook whose
 * commands are joined by `||`, `|` or `&` (CORE-1291, fourth and fifth review of #447).
 */
function hookMovedIntoTest(hook: string, test: string | undefined): boolean {
  if (test === undefined) return false;
  const script = splitScript(test);
  if (script.substitution || script.operators.some((operator) => operator !== "&&")) return false;
  const moved = splitScript(hook);
  if (moved.operators.some((operator) => operator !== "&&" && operator !== ";" && operator !== "\n")) return false;
  const commands = new Set(script.commands);
  return (
    moved.commands.length > 0 &&
    moved.commands.length < script.commands.length &&
    moved.commands.every((command) => commands.has(command))
  );
}

/**
 * Whether a hook the base ran is lost at head: removed or now running nothing (unless its commands moved into the
 * head `test` script), or weakened so that it can no longer fail.
 */
function hookLost(base: string, head: string | undefined, headTest: string | undefined): boolean {
  if (head !== undefined && !isNoopHook(head)) return hookWeakened(base, head);
  return !hookMovedIntoTest(base, headTest);
}

/**
 * The signals of two `scripts` objects: the kinds a head test script has beyond its base value, and a removed hook.
 * A repeated key is read by its first copy by `node --run` and by its last by `JSON.parse`, npm and pnpm (CORE-1291),
 * so each head copy is compared with the base copy of the same role: the first with the first, the last with the last
 * (a single copy is both, and gives a signal when either comparison does), and a copy in between, which no runner
 * reads, with every base copy. A hook is removed when the `scripts` object the runners read, the last, lost it, or when
 * it now runs nothing (`isNoopHook`) while it ran something at the merge base: `node --run` runs no `pretest` or
 * `posttest`.
 */
function scriptsObjectFindings(
  base: PackageScripts,
  head: PackageScripts,
  noTestFiles: boolean,
  tests: TestFiles,
): Finding[] {
  const found = new Map<string, Finding>();
  const add = (line: number | null, kind: Kind) => found.set(`${line}\0${kind}`, { line, kind });
  const baseRun = testRunReader(base.values, firstCopies(base));
  const headRun = testRunReader(head.values, firstCopies(head), { before: baseRun });
  // Read again with doubts about the scripts of other directories. When base gives the same doubt, it is not the change's.
  const baseDoubt = testRunReader(base.values, firstCopies(base), { doubts: true });
  const headDoubt = testRunReader(head.values, firstCopies(head), { before: baseRun, doubts: true });
  for (const key of new Set([...head.entries.keys(), ...head.values.keys()])) {
    if (!key.startsWith("test")) continue;
    const baseCopies = copiesOf(base, key);
    const baseKinds = baseCopies.map((copy) => kindsOf(copy.value, tests, true));
    const baseScopes = baseCopies.map((copy) => scriptCoverage(copy.value));
    const baseRuns = baseCopies.map((copy) => baseRun(copy.value));
    const doubted = baseCopies.map((copy, at) => baseDoubt(copy.value) !== baseRuns[at]);
    const merged = NO_KINDS();
    for (const read of baseKinds) {
      for (const kind of read.now) merged.now.add(kind);
      for (const kind of read.old) merged.old.add(kind);
    }
    const headCopies = copiesOf(head, key);
    // npm and pnpm run a `pre` and a `post` script with this one: tests that moved there may still run. Read once a key.
    let hooks: boolean | undefined;
    const runsBeside = () => {
      hooks ??= headRun.beside(key);
      return hooks;
    };
    headCopies.forEach(({ value, line }, index) => {
      const roles: number[] = [];
      if (baseCopies.length > 0 && index === 0) roles.push(0);
      if (baseCopies.length > 0 && index === headCopies.length - 1) roles.push(baseCopies.length - 1);
      const befores = roles.length > 0 ? roles.map((at) => baseKinds[at] as KindReadings) : [merged];
      const now = kindsOf(value, tests, baseCopies.length > 0);
      let statusLost = false;
      for (const kind of now.now) {
        if (!befores.some((before) => reported(kind, now, before))) continue;
        if (kind === "pass-with-no-tests" && noTestFiles) continue;
        add(line, kind);
        if (STATUS_KINDS.includes(kind)) statusLost = true;
      }
      if (baseScopes.length === 0) return;
      if (!statusLost) {
        for (const at of roles) {
          const was = baseRuns[at] as TestRun;
          const run = (doubted[at] === true ? headRun : headDoubt)(value);
          const lost = lostRun(was, run === "none" && runsBeside() ? "maybe" : run);
          if (lost === null) continue;
          // Several scripts can stand on one line: an unsure finding never replaces a sure one.
          const id = `${line}\0${lost}`;
          const known = found.get(id);
          if (known === undefined || known.unsure === true) found.set(id, lostRunFinding(line, lost, key, was));
        }
      }
      const scope = scriptCoverage(value);
      const narrowed =
        roles.length > 0
          ? roles.some((at) => scriptCoverageNarrowed(baseScopes[at] as ScriptCoverage, scope))
          : baseScopes.every((base) => scriptCoverageNarrowed(base, scope));
      if (narrowed) add(line, "coverage-narrowed");
    });
  }
  for (const key of ["pretest", "posttest"]) {
    const was = base.values.get(key);
    if (was === undefined || isNoopHook(was)) continue;
    if (!hookLost(was, head.values.get(key), head.values.get("test"))) continue;
    add(head.lines.has(key) ? (head.lines.get(key) ?? null) : (base.lines.get(key) ?? null), "hook-removed");
  }
  return [...found.values()];
}

/** How many distinct removed values of one script key the diff-line reading compares coverage with; past it, it reports. */
const MAX_COVERAGE_READINGS = 16;

/** The signals of the added and removed lines of a diff entry: the script lines that are one `"key": "value"` pair. */
function diffLineFindings(hunks: NonNullable<DiffFile["hunks"]>, noTestFiles: boolean, tests: TestFiles): Finding[] {
  const removedKinds = new Map<string, KindReadings>();
  const removedCoverage = new Map<string, { scopes: Map<string, ScriptCoverage>; overflow: boolean }>();
  const removedRuns = new Map<string, Set<TestRun>>();
  const removedHooks: Array<{ key: string; line: number; value: string }> = [];
  const addedHooks = new Map<string, { line: number; value: string }>();
  const addedTests: string[] = [];
  const found: Finding[] = [];
  // The other scripts of the file are not known here, so `npm run <name>` counts by its name.
  const runOf = testRunReader(null);

  for (const hunk of hunks) {
    for (const entry of hunk.removed) {
      const script = parseScriptLine(entry.text);
      if (script === null) continue;
      if (script.key.startsWith("test")) {
        const kinds = removedKinds.get(script.key) ?? NO_KINDS();
        const read = kindsOf(script.value, tests, true);
        for (const kind of read.now) kinds.now.add(kind);
        for (const kind of read.old) kinds.old.add(kind);
        removedKinds.set(script.key, kinds);
        const runs = removedRuns.get(script.key) ?? new Set();
        runs.add(runOf(script.value));
        removedRuns.set(script.key, runs);
        const scope = scriptCoverage(script.value);
        if (carriesCoverage(scope.merged)) {
          const readings = removedCoverage.get(script.key) ?? { scopes: new Map(), overflow: false };
          if (!readings.scopes.has(script.value)) {
            if (readings.scopes.size < MAX_COVERAGE_READINGS) readings.scopes.set(script.value, scope);
            else readings.overflow = true;
          }
          removedCoverage.set(script.key, readings);
        }
      } else if ((script.key === "pretest" || script.key === "posttest") && !isNoopHook(script.value)) {
        removedHooks.push({ key: script.key, line: entry.line, value: script.value });
      }
    }
  }
  for (const hunk of hunks) {
    for (const entry of hunk.added) {
      const script = parseScriptLine(entry.text);
      if (script === null) continue;
      if (script.key === "pretest" || script.key === "posttest") {
        addedHooks.set(script.key, { line: entry.line, value: script.value });
      }
      if (!script.key.startsWith("test")) continue;
      if (script.key === "test") addedTests.push(script.value);
      const before = removedKinds.get(script.key);
      const readings = kindsOf(script.value, tests, before !== undefined);
      let statusLost = false;
      for (const kind of readings.now) {
        if (!reported(kind, readings, before ?? NO_KINDS())) continue;
        if (kind === "pass-with-no-tests" && noTestFiles) continue;
        found.push({ line: entry.line, kind });
        if (STATUS_KINDS.includes(kind)) statusLost = true;
      }
      const run = runOf(script.value);
      const bases = [...(removedRuns.get(script.key) ?? [])];
      const lost = new Set(bases.map((base) => lostRun(base, run)));
      // A key that stands on several removed lines may be another object's: the milder reading counts.
      const kind = lost.size === 1 ? [...lost][0] : lost.size > 1 ? "runner-unknown" : null;
      if (!statusLost && kind != null) {
        const base = bases.includes("maybe") ? "maybe" : "runs";
        found.push(lostRunFinding(entry.line, kind, script.key, base));
      }
      const reading = removedCoverage.get(script.key);
      if (reading !== undefined) {
        const head = scriptCoverage(script.value);
        if (reading.overflow || [...reading.scopes.values()].some((base) => scriptCoverageNarrowed(base, head))) {
          found.push({ line: entry.line, kind: "coverage-narrowed" });
        }
      }
    }
  }
  // A removed hook line whose key no added line brings back as a hook that still checks something, and whose commands
  // no added `test` line holds, is a removed hook; an added hook line that weakened it, or that runs nothing, is
  // reported where it is. A `"pretest": null` line is no script line, so it brings nothing back.
  for (const hook of removedHooks) {
    const readded = addedHooks.get(hook.key);
    const test = addedTests.find((value) => hookMovedIntoTest(hook.value, value));
    if (!hookLost(hook.value, readded?.value, test)) continue;
    found.push({ line: readded === undefined ? hook.line : readded.line, kind: "hook-removed" });
  }
  return found;
}
