import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// A signal that reaches `pharn-guard test --swap-check` during the base run: the base run has a process group of its
// own, so neither a Ctrl-C nor a cancelled job's signal reaches it, and before this was handled it went on after
// pharn-guard ended, in a worktree nobody removed. The CLI is bundled from source and runs as a process of its own.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-swap-stopped-")));
const CLI = join(scratch, "cli.mjs");
// A stand-in for vitest (the basename is what the swap check reads): it passes on the head; on the base, where the
// changed files are appended, it writes its process id and does not end.
const RUNNER = join(scratch, "vitest.mjs");
const started: ChildProcess[] = [];
const baseRuns: number[] = [];

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, "scripts/bundle.mjs"), join(ROOT, "packages/cli/src/index.ts"), CLI], {
    cwd: ROOT,
    stdio: "pipe",
  });
  writeFileSync(
    RUNNER,
    [
      'import { mkdirSync, renameSync, writeFileSync } from "node:fs";',
      "if (process.argv.length > 2) {",
      "  // Written beside it and renamed, so the test never reads half a file.",
      `  writeFileSync(process.env.BASE_RUN + ".tmp", JSON.stringify({ pid: process.pid, cwd: process.cwd() }));`,
      '  renameSync(process.env.BASE_RUN + ".tmp", process.env.BASE_RUN);',
      "  setInterval(() => {}, 1000);",
      "} else {",
      '  mkdirSync("out", { recursive: true });',
      '  writeFileSync("out/junit.xml", \'<testsuites><testsuite name="test/a.test.mjs" tests="1"><testcase classname="test/a.test.mjs" name="a" time="0"/></testsuite></testsuites>\');',
      "}",
      "",
    ].join("\n"),
  );
}, 60_000);
afterAll(() => {
  for (const child of started) child.kill("SIGKILL");
  // A base run a failed test left behind.
  for (const pid of baseRuns) if (alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });

function repository(name: string): string {
  const dir = join(scratch, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, ".gitignore"), "out/\nswap.json\n");
  writeFileSync(join(dir, "src/a.mjs"), "export const a = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "src/a.mjs"), "export const a = 2;\n");
  writeFileSync(join(dir, "test/a.test.mjs"), "// the runner is a stand-in\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "change");
  return dir;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform === "win32")("pharn-guard test --swap-check, stopped by a signal", () => {
  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "%s ends the base run, removes its tree and git's record of it, writes no report and exits 128 + n",
    async (signal) => {
      const dir = repository(signal);
      const temp = join(scratch, `${signal}-temp`);
      mkdirSync(temp);
      const baseRun = join(scratch, `${signal}.json`);
      const args = ["--junit", "out/junit.xml", "--swap-check", "--swap-base", "main", "--swap-report", "swap.json"];
      const child = spawn(process.execPath, [CLI, "test", ...args, "--", process.execPath, RUNNER], {
        cwd: dir,
        env: { ...process.env, RUNNER_TEMP: temp, BASE_RUN: baseRun },
        stdio: ["ignore", "ignore", "pipe"],
      });
      started.push(child);
      let err = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8");
      });
      const ended = new Promise<[number | null, string | null]>((done) => {
        child.once("close", (code, by) => done([code, by]));
      });
      await expect.poll(() => existsSync(baseRun), { timeout: 30_000, message: err }).toBe(true);
      const { pid, cwd } = JSON.parse(readFileSync(baseRun, "utf8")) as { pid: number; cwd: string };
      baseRuns.push(pid);
      expect(cwd.startsWith(temp)).toBe(true);
      expect(alive(pid)).toBe(true);

      child.kill(signal);
      expect(await ended, err).toEqual([128 + constants.signals[signal], null]);
      expect(err).toContain(`swap check: stopped by ${signal}`);
      expect(alive(pid)).toBe(false);
      baseRuns.pop();
      expect(readdirSync(temp)).toEqual([]);
      expect(git(dir, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
      expect(existsSync(join(dir, "swap.json"))).toBe(false);
    },
    60_000,
  );
});
