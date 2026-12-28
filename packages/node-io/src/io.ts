import { execFile, spawn } from "node:child_process";
import { open, readdir, readFile as readFileText } from "node:fs/promises";
import {
  DEPENDENCY_BESIDE_LIMITS,
  DEPENDENCY_SOURCE_LIMITS,
  type DirEntry,
  REQUIREMENT_FILE_LIMITS,
} from "@pharn-guard/core";

/** A git call is killed after this long, so a hung git cannot hang the CLI or stall the job until its own timeout. */
export const GIT_TIMEOUT_MS = 120_000;

/**
 * The only git subcommands the shared runners run. All are local and read-only: none contacts a remote, so none
 * takes `--upload-pack` or `--receive-pack`. Pharn Guard runs `cat-file` (without `--textconv` or `--filters`, which can
 * run a configured program), `check-attr` (only with `--source` at a commit id, CORE-1347), `diff`, `ls-files`,
 * `ls-tree`, `merge-base` and `rev-parse`; `log` and `hash-object`
 * (without `-w`, it writes nothing) are what the tests of these runners use. Each runs with the environment without
 * `GIT_ENV_REMOVED` (`gitEnv`).
 */
export const LOCAL_GIT_SUBCOMMANDS = [
  "cat-file",
  "check-attr",
  "diff",
  "hash-object",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "rev-parse",
] as const;

/**
 * Environment variables git's children never get: `GIT_ATTR_SOURCE` points git's attribute lookup at another tree,
 * `GIT_DIFF_OPTS` wins over `--unified=0` on the command line, and the pathspec variables change what a pathspec such
 * as `:/` matches (with `GIT_LITERAL_PATHSPECS=1`, `git ls-files -- :/` lists nothing).
 */
export const GIT_ENV_REMOVED: readonly string[] = [
  "GIT_ATTR_SOURCE",
  "GIT_DIFF_OPTS",
  "GIT_GLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_LITERAL_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
];

/**
 * Git config overrides passed before every subcommand. An empty `core.fsmonitor` disables both hook commands and the
 * builtin fsmonitor daemon on every supported git version (>= 2.30; git before 2.36 reads `false` as a command path),
 * and `-c` on the command line wins over repository, worktree, global, system and environment config.
 */
export const GIT_SAFE_CONFIG_ARGS: readonly string[] = ["-c", "core.fsmonitor="];

/**
 * The environment for a git child: `source` (`process.env`, read on each call) without `GIT_ENV_REMOVED`, with `extra`
 * set over it. Names are compared upper-cased, because Windows reads environment names case-insensitively; every other
 * variable keeps its own spelling (`PATH` or `Path`, `HOME`, `GIT_DIR`, `GIT_CONFIG_*`, proxies, locale).
 */
export function gitEnv(
  extra: Readonly<Record<string, string>> = {},
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const drop = new Set([...GIT_ENV_REMOVED, ...Object.keys(extra).map((name) => name.toUpperCase())]);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && !drop.has(name.toUpperCase())) env[name] = value;
  }
  return Object.assign(env, extra);
}

/** Options that make git run another program or write a file. Refused before `--end-of-options` or `--`. */
const REFUSED_OPTION_PREFIXES = ["--upload-pack", "--receive-pack", "--exec", "--output", "--ext-diff"];

/**
 * A new argument list for a git call the shared runners allow, or an Error saying why the call is refused. The
 * subcommand in the result is the allowlist's own constant, never the caller's string. Options are checked up to
 * the first `--end-of-options` or `--`; what follows is a revision or a path, not an option.
 */
export function localGitArgs(args: readonly string[]): string[] {
  const subcommand = LOCAL_GIT_SUBCOMMANDS.find((name) => name === args[0]);
  if (subcommand === undefined) {
    throw new Error(
      `git ${args[0] ?? ""} is not allowed: Pharn Guard runs only these git subcommands: ${LOCAL_GIT_SUBCOMMANDS.join(", ")}`,
    );
  }
  const safe: string[] = [subcommand];
  let options = true;
  for (const arg of args.slice(1)) {
    if (options && (arg === "--end-of-options" || arg === "--")) {
      options = false;
    } else if (
      options &&
      (REFUSED_OPTION_PREFIXES.some((prefix) => arg.startsWith(prefix)) ||
        (subcommand === "hash-object" && arg === "-w") ||
        (subcommand === "cat-file" && (arg.startsWith("--textconv") || arg.startsWith("--filters"))))
    ) {
      throw new Error(`git ${subcommand}: the option "${arg}" is not allowed`);
    }
    safe.push(`${arg}`);
  }
  return safe;
}

const SAFE_ATTR_HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|HEAD)$/i;

/**
 * The head revision whose committed `.gitattributes` a `git diff ... --end-of-options base...head` call should read,
 * when `head` is a full commit id or `HEAD`. Undefined for any other diff call.
 */
function diffAttrHead(args: readonly string[]): string | undefined {
  const end = args.indexOf("--end-of-options");
  if (end === -1 || end + 1 >= args.length) return undefined;
  const range = args[end + 1] ?? "";
  const parts = range.split("...");
  if (parts.length !== 2) return undefined;
  const head = parts[1] ?? "";
  return SAFE_ATTR_HEAD.test(head) ? head : undefined;
}

const SAFE_ATTR_SOURCE = /^--source=(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** The options `git check-attr` may take besides its one `--source=<commit id>`. */
const CHECK_ATTR_OPTIONS: ReadonlySet<string> = new Set(["-z", "--stdin"]);

/**
 * Hardened arguments and environment for a validated local git call, with `extra` set in its environment. For `diff`
 * (CORE-1347), isolates attribute lookup from `/etc/gitattributes`, user/repo `core.attributesFile`, low
 * `core.bigFileThreshold`, and — on git 2.41+ when `base...head` names a commit id or `HEAD` — untracked or gitignored
 * working-tree `.gitattributes` files via `GIT_ATTR_SOURCE` (git 2.41+) and `-c attr.tree=<head>` (git 2.43+). For
 * `check-attr`, which must name the tree it reads with exactly one `--source=<commit id>` (git 2.40+) and may take no
 * other option than `-z` and `--stdin` (else the call is refused before git starts), the same isolation from
 * `/etc/gitattributes` and `core.attributesFile`.
 */
function gitExecution(
  safeArgs: string[],
  extra: Readonly<Record<string, string>> = {},
): { args: string[]; env: NodeJS.ProcessEnv } {
  if (safeArgs[0] === "check-attr") {
    // Every option is one of these exact spellings: git takes an unambiguous abbreviation (`--sourc=HEAD`) as the
    // option itself, so a prefix check would let another tree through.
    const stop = safeArgs.findIndex((arg) => arg === "--" || arg === "--end-of-options");
    const optionArgs = (stop === -1 ? safeArgs : safeArgs.slice(0, stop)).slice(1).filter((arg) => arg.startsWith("-"));
    const sources = optionArgs.filter((arg) => SAFE_ATTR_SOURCE.test(arg));
    if (sources.length !== 1 || !optionArgs.every((arg) => CHECK_ATTR_OPTIONS.has(arg) || SAFE_ATTR_SOURCE.test(arg))) {
      throw new Error("git check-attr: Pharn Guard runs it only with --source=<commit id>, -z and --stdin");
    }
    return {
      args: ["-c", "core.attributesFile=/dev/null", ...safeArgs],
      env: gitEnv({ ...extra, GIT_ATTR_NOSYSTEM: "1" }),
    };
  }
  if (safeArgs[0] !== "diff") return { args: safeArgs, env: gitEnv(extra) };
  const head = diffAttrHead(safeArgs);
  const config = ["-c", "core.attributesFile=/dev/null", "-c", "core.bigFileThreshold=512m"];
  const attrs: Record<string, string> = { ...extra, GIT_ATTR_NOSYSTEM: "1" };
  if (head !== undefined) {
    config.push("-c", `attr.tree=${head}`);
    attrs.GIT_ATTR_SOURCE = head;
  }
  return { args: [...config, ...safeArgs], env: gitEnv(attrs) };
}

/**
 * git's stdout as UTF-8 text chunks, with no buffer limit. Iteration throws git's stderr when git fails, and says
 * that git timed out when the timer killed it. Stdin stays an open pipe, as with `execFile`. Only a call
 * `localGitArgs` allows is run; any other throws on the first iteration, before git starts. git runs with
 * `GIT_SAFE_CONFIG_ARGS` (`-c core.fsmonitor=`) and the environment without `GIT_ENV_REMOVED` (`gitEnv`).
 */
export async function* streamGit(
  cwd: string,
  gitArgs: string[],
  timeoutMs: number = GIT_TIMEOUT_MS,
): AsyncGenerator<string> {
  const safe = localGitArgs(gitArgs);
  const { args, env } = gitExecution(safe);
  const child = spawn("git", [...GIT_SAFE_CONFIG_ARGS, ...args], { cwd, stdio: ["pipe", "pipe", "pipe"], env });
  let stderr = "";
  let timedOut = false;
  // Nothing is written to stdin; a broken pipe on it must not become an uncaught error.
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  // Attached up front, so a failure that happens while the consumer is busy is never an unhandled rejection.
  const closed = new Promise<{ code: number | null; error?: Error }>((done) => {
    child.on("error", (error) => done({ code: null, error }));
    child.on("close", (code) => done({ code }));
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  try {
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) yield chunk as string;
    const { code, error } = await closed;
    if (timedOut) throw new Error(`git ${safe[0] ?? ""} timed out after ${timeoutMs / 1000} s`);
    if (error) throw error;
    if (code !== 0) throw new Error(stderr || `Command failed: git ${safe.join(" ")}`);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

/**
 * git's whole stdout as one text. Rejects with git's stderr when git fails, and says when git timed out. Only a call
 * `localGitArgs` allows is run; any other rejects before git starts. git runs with `GIT_SAFE_CONFIG_ARGS`
 * (`-c core.fsmonitor=`) and the environment without `GIT_ENV_REMOVED` (`gitEnv`).
 */
export function runGit(cwd: string, gitArgs: string[], timeoutMs: number = GIT_TIMEOUT_MS): Promise<string> {
  let safe: string[];
  let execution: { args: string[]; env: NodeJS.ProcessEnv };
  try {
    safe = localGitArgs(gitArgs);
    execution = gitExecution(safe);
  } catch (err) {
    return Promise.reject(err);
  }
  const { args, env } = execution;
  return new Promise((ok, fail) => {
    execFile(
      "git",
      [...GIT_SAFE_CONFIG_ARGS, ...args],
      { cwd, maxBuffer: 256 * 1024 * 1024, encoding: "utf8", timeout: timeoutMs, env },
      (err, stdout, stderr) => {
        if (err?.killed) fail(new Error(`git ${safe[0] ?? ""} timed out after ${timeoutMs / 1000} s`));
        else if (err) fail(new Error(stderr || err.message));
        else ok(stdout);
      },
    );
  });
}

/**
 * The most git's stdout may hold in `runGitBatch`: the largest read plan one `cat-file --batch` call serves, which is
 * two sides of the dependency sources (or of the files requirements files include) and the files read beside them, with
 * 16 MiB for the header lines. It follows from the plans' caps, so a change within them can never overflow it: an
 * overflow loses every file of the call, and the dependency check then only warns.
 */
const GIT_BATCH_MAX_BUFFER =
  2 * Math.max(DEPENDENCY_SOURCE_LIMITS.totalBytes, REQUIREMENT_FILE_LIMITS.totalBytes) +
  DEPENDENCY_BESIDE_LIMITS.totalBytes +
  16 * 1024 * 1024;

/**
 * Runs git with `input` written to its stdin and resolves its whole stdout as bytes (for `cat-file --batch`, whose
 * output is not text). Rejects with git's stderr when git fails, and says when git timed out. Only a call
 * `localGitArgs` allows is run; any other rejects before git starts. git runs with `GIT_SAFE_CONFIG_ARGS`
 * (`-c core.fsmonitor=`), the environment without `GIT_ENV_REMOVED` (`gitEnv`), and `GIT_NO_LAZY_FETCH=1` keeps a
 * partial clone from fetching a missing object from its remote: the call stays local.
 */
export function runGitBatch(
  cwd: string,
  gitArgs: string[],
  input: string,
  timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<Buffer> {
  let safe: string[];
  let execution: { args: string[]; env: NodeJS.ProcessEnv };
  try {
    safe = localGitArgs(gitArgs);
    execution = gitExecution(safe, { GIT_NO_LAZY_FETCH: "1" });
  } catch (err) {
    return Promise.reject(err);
  }
  const { args, env } = execution;
  return new Promise((ok, fail) => {
    const child = execFile(
      "git",
      [...GIT_SAFE_CONFIG_ARGS, ...args],
      {
        cwd,
        maxBuffer: GIT_BATCH_MAX_BUFFER,
        encoding: "buffer",
        timeout: timeoutMs,
        env,
      },
      (err, stdout, stderr) => {
        if (err?.killed) fail(new Error(`git ${safe[0] ?? ""} timed out after ${timeoutMs / 1000} s`));
        else if (err) fail(new Error(stderr.toString("utf8") || err.message));
        else ok(stdout);
      },
    );
    // A broken pipe on stdin (git exited early) is reported through the exit code, not as an uncaught error.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** File contents as UTF-8 text, or null when the file does not exist. */
export async function readFile(path: string): Promise<string | null> {
  try {
    return await readFileText(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** The file as UTF-8 text chunks, or null when it does not exist. */
export async function readFileStream(path: string): Promise<AsyncIterable<string> | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  // The stream decodes a multi-byte character cut by a read boundary whole, keeps a BOM, and closes the handle
  // when it ends or is destroyed.
  return handle.createReadStream({ encoding: "utf8" });
}

/**
 * The entries of a directory, with symbolic links reported as such and never followed; null when the directory does
 * not exist or is not a directory.
 */
export async function listDir(path: string): Promise<DirEntry[] | null> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    // A symbolic link is reported as one (Node does not follow it here), whatever it points to.
    return entries.map(
      (entry): DirEntry => ({
        name: entry.name,
        kind: entry.isSymbolicLink()
          ? "symlink"
          : entry.isDirectory()
            ? "directory"
            : entry.isFile()
              ? "file"
              : "other",
      }),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}
