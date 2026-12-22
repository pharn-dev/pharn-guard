// Measures the task contract checks SC02 and SC03 on the merged pull requests of `fixtures/spec-corpus/` and writes the
// review CSV that is then rated by hand (its README has the rules, docs/PRECISION.md the results). A dev-only maintainer
// script, never part of the Action or the CLI; nothing the Action bundles imports it. Node built-ins only.
//
//   node scripts/spec-corpus-run.mjs --out <file.csv> [--corpus <dir>] [--pr <n>] [--cli <file>] [--keep <dir>]
//                                    [--timeout <seconds>]
//   node scripts/spec-corpus-run.mjs --ids --pr <n> [--corpus <dir>] [--timeout <seconds>]
//
// Run `pnpm build` first: it uses the built CLI and the built contract and JUnit readers of core.
//
// The run, per pull request: read the contract of its description, add a detached worktree of its merge commit in a
// fresh temporary directory, install from the local pnpm store, run the test files the contract names, run
// `check --base HEAD^` with the contract there, turn the findings into rows, remove the worktree. Rows carry severity
// `block`, the level that is measured; the report itself says `warn`.
//
// `--ids` prints the ids of the tests that passed at the head the pull request was opened with, one per line, from the
// test files changed by then. A contract takes its test ids from this list.
//
// This runs this repository's own old code: use it with commits you trust. It never downloads a package. When the store
// lacks one, it stops and names the commit whose lockfile has to be fetched by hand. Only `--ids` uses the network, for
// one `git fetch` of the opening head.
//
// The CSV is rewritten whole, sorted, after every pull request; a rerun skips those already in `--out` and keeps their
// rows and verdicts. One that cannot be run gets an `error` row and the run goes on.
//
// Exit codes: 0 the CSV or the ids were written (error rows included), 1 I/O failed or a package is missing, 2 usage
// error (before any git call), 130 interrupted.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { errorRow, parseCsv, serializeCsv } from "./corpus-lib.mjs";
import { cleanEnv, cliProblem, detailText, stderrCause } from "./corpus-run.mjs";

const USAGE = [
  "usage: node scripts/spec-corpus-run.mjs --out <file.csv> [--corpus <dir>] [--pr <n>] [--cli <file>] [--keep <dir>] [--timeout <seconds>]",
  "       node scripts/spec-corpus-run.mjs --ids --pr <n> [--corpus <dir>] [--timeout <seconds>]",
].join("\n");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const DEFAULT_TIMEOUT_S = 900;

/** Run beside the contract's own files: without it, a contract whose files are all gone would be "not checked". */
export const ANCHOR_TEST = "packages/core/test/purity.test.ts";
/** Under `/coverage/`, which this repository ignores, so neither counts as a committed file. */
export const JUNIT_PATH = "coverage/spec-corpus.junit.xml";
export const CONTRACT_PATH = "coverage/spec-corpus.contract.json";

/** The test files vitest.config.ts includes. */
const TEST_FILE = /^packages\/[^/]+\/test\/(?:.+\/)?[^/]+\.test\.ts$/;

/** Variables that point git at another repository, and the one that makes this repository's vitest write a second report. */
const DROPPED_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "PHARN_TEST_RESULTS",
];

/** Ends the whole run without a row, so that a rerun takes the pull request up again. */
class StopRun extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// --- Arguments and corpus --------------------------------------------------------------------------------

/** Pure flag parsing: { options } or { error }. */
export function parseArgs(argv) {
  const values = new Map();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!["--ids", "--out", "--corpus", "--pr", "--cli", "--keep", "--timeout"].includes(flag))
      return { error: `unknown option ${flag}` };
    if (values.has(flag)) return { error: `${flag} given twice` };
    if (flag === "--ids") {
      values.set(flag, true);
      continue;
    }
    const value = argv[++i];
    if (value === undefined || value === "") return { error: `missing value for ${flag}` };
    values.set(flag, value);
  }
  for (const flag of ["--pr", "--timeout"]) {
    if (values.has(flag) && !/^[1-9]\d{0,8}$/.test(values.get(flag)))
      return { error: `${flag} needs a positive integer, got ${values.get(flag)}` };
  }
  const ids = values.has("--ids");
  if (ids) {
    if (!values.has("--pr")) return { error: "--ids needs --pr" };
    for (const flag of ["--out", "--cli", "--keep"])
      if (values.has(flag)) return { error: `${flag} does not go with --ids` };
  } else if (!values.has("--out")) return { error: "--out is required" };

  const path = (flag, fallback) => (values.has(flag) ? resolve(values.get(flag)) : fallback);
  return {
    options: {
      ids,
      corpus: path("--corpus", join(ROOT, "fixtures", "spec-corpus")),
      out: path("--out", undefined),
      pr: values.has("--pr") ? Number(values.get("--pr")) : undefined,
      cli: path("--cli", join(ROOT, "packages", "cli", "dist", "index.js")),
      keep: path("--keep", undefined),
      timeout: values.has("--timeout") ? Number(values.get("--timeout")) : DEFAULT_TIMEOUT_S,
    },
  };
}

/** The one manifest of a corpus directory, validated. Throws an Error naming the file. */
export function loadCorpus(dir) {
  const names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  if (names.length !== 1) throw new Error(`${dir}: expected one .json file, found ${names.length}`);
  const path = join(dir, names[0]);
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
  if (typeof doc?.repo !== "string" || !REPO_PATTERN.test(doc.repo))
    throw new Error(`${path}: repo must be owner/name`);
  if (!Array.isArray(doc.prs)) throw new Error(`${path}: prs must be an array`);
  const seen = new Set();
  doc.prs.forEach((pr, index) => {
    const where = `${path}: prs[${index}]`;
    if (!Number.isInteger(pr?.number) || pr.number <= 0) throw new Error(`${where}: number must be a positive integer`);
    if (seen.has(pr.number)) throw new Error(`${where}: #${pr.number} is listed twice`);
    seen.add(pr.number);
    for (const key of ["openedSha", "mergeCommitSha"])
      if (typeof pr[key] !== "string" || !SHA_PATTERN.test(pr[key]))
        throw new Error(`${where}: ${key} must be 40 lower-case hex digits`);
  });
  return { repo: doc.repo, prs: doc.prs };
}

// --- The contract ----------------------------------------------------------------------------------------

/** Why the reader's answer (`readDescriptionContract`) is no whole contract, or null when it is one. */
function contractProblem(read) {
  if (read.kind === "none") return "no task contract block in the description";
  if (read.kind === "unusable") {
    const { reason, at } = read.problem;
    return `the task contract cannot be used: ${reason}${at === undefined ? "" : ` at ${at === "" ? "its top level" : at}`}`;
  }
  return read.document.form === "whole" ? null : "the task contract holds only a task id";
}

/** A parsed contract as the document it was read from, for the CLI's `--task-contract`. */
export function contractDocument(contract) {
  const optional = (key, value) => (value === undefined ? {} : { [key]: value });
  return {
    schema: "task-contract.v1",
    task: { id: contract.taskId, ...optional("sha256", contract.taskSha256) },
    criteria: contract.criteria.map(({ id, text, tests }) => ({ id, text, tests })),
    ...optional("unassigned_tests", contract.unassignedTests),
    ...optional("tests_declared_by", contract.testsDeclaredBy),
    ...optional("allowed_paths", contract.allowedPaths),
    ...optional("protected_paths", contract.protectedPaths),
  };
}

/** The test file of a vitest JUnit id: the part before the first `::`. */
const fileOfId = (id) => id.split("::", 1)[0];

/** The test files to run for a contract, each once, and the anchor. */
export function testFilesOf(contract) {
  const named = contract.criteria.flatMap(({ tests }) => tests.map(fileOfId));
  return [...new Set([...named, ANCHOR_TEST])];
}

// --- Rows ------------------------------------------------------------------------------------------------

/**
 * The rows of one report: one per finding, a `none` row for each check that ran and found nothing, and an `error` row for
 * each that did not run or did not see everything.
 */
export function rowsFromSpecReport(repo, pr, report) {
  const row = (fields) => ({ ...errorRow(repo, pr, ""), ...fields });
  const error = (detail) => errorRow(repo, pr, detailText(detail));
  const { spec } = report;
  if (spec?.source !== "file")
    return [error(`the CLI used no task contract: ${spec?.reason ?? "no spec in the report"}`)];

  const rows = spec.signals.map((signal) =>
    signal.id === "SC02"
      ? row({
          signal: "SC02",
          severity: "block",
          path: fileOfId(signal.test),
          code: "TASK_CONTRACT_SC02",
          detail: `${signal.result} ${signal.criterion}: ${signal.test}`,
        })
      : row({
          signal: "SC03",
          severity: "block",
          path: signal.path,
          code: "TASK_CONTRACT_SC03",
          detail: signal.rule,
        }),
  );
  const none = (code, detail) => row({ signal: "none", code, detail });

  const { testResults: tests, scope } = spec;
  if (tests?.checked !== true) rows.push(error(`SC02 not checked: ${tests?.reason ?? "no outcome"}`));
  else if (tests.incomplete) rows.push(error("SC02 incomplete: some test results were not read"));
  else if (tests.notPassed === 0) rows.push(none("TASK_CONTRACT_SC02", `${tests.passed} tests passed`));

  if (scope?.checked !== true) rows.push(error(`SC03 not checked: ${scope?.reason ?? "no outcome"}`));
  else if (scope.outside + scope.protected === 0)
    rows.push(none("TASK_CONTRACT_SC03", `${scope.paths} paths, ${scope.generated ?? 0} generated`));

  if (spec.signalsOmitted !== undefined) rows.push(error(`the report left out ${spec.signalsOmitted} findings`));
  return rows;
}

// --- Processes -------------------------------------------------------------------------------------------

/**
 * Runs a command to its end. `spawnSync` keeps the children in this process's group, so Ctrl-C reaches them too; the run
 * then stops here, after the worktree is removed. A SIGTERM is never the timeout below, which kills with SIGKILL.
 */
function run(command, args, { cwd, env, timeout }) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
    timeout: timeout * 1000,
    killSignal: "SIGKILL",
  });
  if (["SIGINT", "SIGTERM"].includes(result.signal) || result.status === 130 || result.status === 143)
    throw new StopRun("interrupted", 130);
  const timedOut = result.error?.code === "ETIMEDOUT";
  return {
    code: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut,
    spawnError: result.error === undefined || timedOut ? null : result.error.message,
  };
}

const succeeded = (result) => result.code === 0 && !result.timedOut && result.spawnError === null;

/** The caller's environment for the install and the tests. Not `cleanEnv`: its settings would reach the tests' own git. */
export function testEnv(base) {
  const env = { ...base };
  for (const name of DROPPED_VARIABLES) delete env[name];
  return env;
}

/** One git call with hooks, gc and maintenance off. Returns its output; throws with the cause when it fails. */
function git(root, args) {
  const result = run("git", args, { cwd: root, env: cleanEnv(process.env), timeout: 600 });
  if (succeeded(result)) return result.stdout;
  const cause =
    stderrCause(result.stderr) ?? result.spawnError ?? (result.timedOut ? "timed out" : `exit ${result.code}`);
  throw new Error(`git ${args[0]}: ${cause}`);
}

/**
 * Calls `use` with a detached worktree of a commit in a fresh temporary directory, and removes that worktree whatever
 * happens. Only by its own path, never `git worktree prune`: other work may share this repository.
 */
function withCheckout(root, sha, use) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "pharn-spec-corpus-"));
  const dir = join(parent, "checkout");
  let added = false;
  try {
    git(root, ["worktree", "add", "--detach", dir, sha]);
    added = true;
    return use(dir);
  } finally {
    try {
      if (added || existsSync(dir)) git(root, ["worktree", "remove", "--force", dir]);
    } catch (error) {
      process.stderr.write(`spec-corpus-run: ${dir} is still registered as a worktree: ${error.message}\n`);
    }
    rmSync(parent, { recursive: true, force: true });
  }
}

/** Installs a checkout's packages from the local pnpm store only. */
export function installOffline(dir, { env, timeout }) {
  const result = run("pnpm", ["install", "--frozen-lockfile", "--offline"], { cwd: dir, env, timeout });
  if (succeeded(result)) return;
  const output = `${result.stderr}\n${result.stdout}`;
  const line = output.split("\n").find((text) => text.includes("ERR_PNPM_")) ?? cliProblem(result, timeout);
  if (!/ERR_PNPM_NO_OFFLINE_/.test(output)) throw new Error(`pnpm install: ${line.trim()}`);
  const commit = git(dir, ["log", "-1", "--format=%H", "--", "pnpm-lock.yaml"]).trim();
  throw new StopRun(
    `the pnpm store lacks a package of the lockfile of ${commit} (${detailText(line.trim())}). Fetch it by hand, with \`pnpm fetch\` in a checkout of that commit, and run this again`,
    1,
  );
}

/** Runs test files of a checkout with its own vitest, which writes `JUNIT_PATH`. */
export function runVitest(dir, files, { env, timeout }) {
  const vitest = ["node_modules/vitest/vitest.mjs", "run", "--reporter=junit", `--outputFile=${JUNIT_PATH}`];
  return run(process.execPath, [...vitest, "--maxWorkers=2", ...files], { cwd: dir, env, timeout });
}

/** Installs a checkout, runs these test files in it and returns the path of the JUnit file. A failed test is no problem. */
function testCheckout(dir, files, { timeout }, deps) {
  const context = { env: testEnv(process.env), timeout };
  deps.install(dir, context);
  mkdirSync(join(dir, dirname(JUNIT_PATH)), { recursive: true });
  const result = deps.runTests(dir, files, context);
  const junit = join(dir, JUNIT_PATH);
  if ((result.code !== 0 && result.code !== 1) || result.timedOut || !existsSync(junit))
    throw new Error(`the test run gave no result: ${cliProblem(result, timeout)}`);
  return junit;
}

// --- The run ---------------------------------------------------------------------------------------------

/**
 * The rows of one pull request. `deps` holds `readContract` (core's `readDescriptionContract`), `install` and `runTests`.
 * Throws only `StopRun`.
 */
export function measurePullRequest(options, pr, description, deps) {
  const { repo, root, cli, keep, timeout } = options;
  const read = deps.readContract(description);
  const problem = contractProblem(read);
  if (problem !== null) return [errorRow(repo, pr.number, detailText(problem))];
  const { contract } = read.document;
  try {
    return withCheckout(root, pr.mergeCommitSha, (dir) => {
      const junit = testCheckout(dir, testFilesOf(contract), options, deps);
      if (keep !== undefined) copyFileSync(junit, join(keep, `${pr.number}.junit.xml`));
      writeFileSync(join(dir, CONTRACT_PATH), JSON.stringify(contractDocument(contract)));
      const checks = ["--no-policy", "--test-integrity", "off", "--dependencies", "never"];
      const inputs = ["--task-contract", CONTRACT_PATH, "--junit", JUNIT_PATH];
      const result = run(
        process.execPath,
        [cli, "check", "--base", "HEAD^", ...checks, ...inputs, "--format", "json"],
        { cwd: dir, env: cleanEnv(process.env), timeout },
      );
      let report;
      try {
        if (result.code === 0 || result.code === 1) report = JSON.parse(result.stdout);
      } catch {
        // the error below says why
      }
      if (report === undefined) throw new Error(`pharn-guard check: ${cliProblem(result, timeout)}`);
      if (keep !== undefined) writeFileSync(join(keep, `${pr.number}.report.json`), result.stdout);
      return rowsFromSpecReport(repo, pr.number, report);
    });
  } catch (error) {
    if (error instanceof StopRun) throw error;
    return [errorRow(repo, pr.number, detailText(error.message))];
  }
}

let stopping = false;

/**
 * Runs `selected` one after another and writes the CSV after each. Pull requests in `kept` are skipped, their rows stay.
 * After a stop, the rows of the last one are written only when it was measured whole: an `error` row may be the stop's own
 * doing. `deps.stopped` says whether a stop is pending (the default: a signal came).
 */
export async function runCorpus(options, selected, kept, deps) {
  const stopped = deps.stopped ?? (() => stopping);
  const rows = [...kept];
  const done = new Set(kept.map((row) => `${row.repo}#${row.pr}`));
  for (const pr of selected) {
    const name = `${options.repo}#${pr.number}`;
    if (done.has(name)) {
      process.stderr.write(`spec-corpus-run: ${name} is in the CSV already, skipped\n`);
      continue;
    }
    const description = readFileSync(join(options.corpus, "descriptions", `${pr.number}.md`), "utf8");
    const started = Date.now();
    const added = measurePullRequest(options, pr, description, deps);
    // Lets a signal that came during the pull request reach its handler.
    await new Promise((next) => setImmediate(next));
    const stop = stopped();
    if (stop && added.some((row) => row.signal === "error")) throw new StopRun("interrupted", 130);
    rows.push(...added);
    const tmp = `${options.out}.tmp`;
    writeFileSync(tmp, serializeCsv(rows));
    renameSync(tmp, options.out);
    const count = (signal) => added.filter((row) => row.signal === signal).length;
    const seconds = Math.round((Date.now() - started) / 1000);
    process.stderr.write(
      `spec-corpus-run: ${name}: ${count("SC02")} SC02, ${count("SC03")} SC03, ${count("error")} errors (${seconds} s)\n`,
    );
    if (stop) throw new StopRun("interrupted", 130);
  }
}

/** The ids that passed in every case of theirs, in the order of the results. */
export function passedIds(results) {
  const notPassed = new Set(results.cases.filter(({ status }) => status !== "passed").map(({ id }) => id));
  return [...new Set(results.cases.map(({ id }) => id))].filter((id) => !notPassed.has(id));
}

/**
 * The tests at the head a pull request was opened with: the test files changed by then, the ids that passed, and how many
 * others there are. `deps` holds `parseResults` (core's `parseJunitSources`), `install` and `runTests`.
 */
export function idsAtOpening(options, pr, deps) {
  const { root } = options;
  git(root, ["fetch", "--no-tags", "--no-write-fetch-head", "origin", pr.openedSha]);
  const base = git(root, ["merge-base", `${pr.mergeCommitSha}^`, pr.openedSha]).trim();
  const changed = git(root, ["diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", base, pr.openedSha]);
  const files = changed.split("\0").filter((path) => TEST_FILE.test(path));
  if (files.length === 0) return { files, passed: [], others: 0 };
  return withCheckout(root, pr.openedSha, (dir) => {
    const text = readFileSync(testCheckout(dir, files, options, deps), "utf8");
    const results = deps.parseResults({ files: [{ path: JUNIT_PATH, text }] });
    if (results.parsed !== 1 || results.droppedCases > 0) throw new Error("the JUnit file could not be read whole");
    const passed = passedIds(results);
    return { files, passed, others: new Set(results.cases.map(({ id }) => id)).size - passed.length };
  });
}

// --- Main ------------------------------------------------------------------------------------------------

function fail(message, code) {
  process.stderr.write(`spec-corpus-run: ${message}\n${code === 2 ? `${USAGE}\n` : ""}`);
  return code;
}

async function main(argv) {
  const parsed = parseArgs(argv);
  if ("error" in parsed) return fail(parsed.error, 2);
  const { options } = parsed;
  // Not `dist/index.js`: it needs the version the bundler puts in.
  const built = (path) => join(ROOT, "packages", "core", "dist", path);
  for (const file of [built("spec/block.js"), built("junit/results.js"), ...(options.ids ? [] : [options.cli])])
    if (!existsSync(file)) return fail(`${file}: file not found (run \`pnpm build\` first)`, 2);

  let selected;
  try {
    const corpus = loadCorpus(options.corpus);
    Object.assign(options, { repo: corpus.repo, root: ROOT });
    selected = options.pr === undefined ? corpus.prs : corpus.prs.filter(({ number }) => number === options.pr);
  } catch (error) {
    return fail(error.message, 1);
  }
  if (selected.length === 0) return fail(`--pr ${options.pr}: not in ${options.corpus}`, 2);

  const { readDescriptionContract } = await import(pathToFileURL(built("spec/block.js")).href);
  const { parseJunitSources } = await import(pathToFileURL(built("junit/results.js")).href);
  const deps = {
    readContract: readDescriptionContract,
    parseResults: parseJunitSources,
    install: installOffline,
    runTests: runVitest,
  };
  try {
    if (options.ids) {
      const { files, passed, others } = idsAtOpening(options, selected[0], deps);
      process.stdout.write(passed.map((id) => `${id}\n`).join(""));
      process.stderr.write(
        `spec-corpus-run: ${passed.length} tests passed, ${others} did not, in ${files.length} changed test files\n`,
      );
      return 0;
    }
    const kept = existsSync(options.out) ? parseCsv(readFileSync(options.out, "utf8")) : [];
    mkdirSync(dirname(options.out), { recursive: true });
    if (options.keep !== undefined) mkdirSync(options.keep, { recursive: true });
    await runCorpus(options, selected, kept, deps);
    return 0;
  } catch (error) {
    return fail(error.message, error instanceof StopRun ? error.code : 1);
  }
}

function isDirectRun() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  for (const name of ["SIGINT", "SIGTERM"]) {
    process.on(name, () => {
      stopping = true;
    });
  }
  process.exitCode = await main(process.argv.slice(2));
}
