import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";

// Flaky tests (A6) in the CLI: `pharn-guard test -- <command>` with its real Node deps runs a tiny fixture command
// (fixtures/junit/command.mjs, run with process.execPath) that copies a JUnit fixture and exits with a given code; and
// `pharn-guard check --junit` fills the report's flaky object. No network call is ever made.

const FIXTURES = fileURLToPath(new URL("../../../fixtures/junit/", import.meta.url));
const COMMAND = join(FIXTURES, "command.mjs");
const FAILING = join(FIXTURES, "failing.xml");

let dir: string;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-test-cmd-")));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function cli(args: string[], cwd = dir) {
  const { main } = await import("../src/main.js");
  const { nodeDeps } = await import("../src/nodeDeps.js");
  const deps = nodeDeps(cwd);
  let out = "";
  let err = "";
  deps.stdout = (text) => {
    out += text;
  };
  deps.stderr = (text) => {
    err += text;
  };
  const code = await main(args, deps);
  return { code, out, err };
}

/** `pharn-guard test` running the fixture command that writes `out/<name>` from failing.xml and exits with `exit`. */
const withJunit = (name: string, exit: number) =>
  cli([
    "test",
    "--junit",
    `out/${name}`,
    "--",
    process.execPath,
    COMMAND,
    "junit",
    FAILING,
    `out/${name}`,
    String(exit),
  ]);

describe("pharn-guard test", { timeout: 60_000 }, () => {
  it("passes the command's own exit code through", async () => {
    expect((await cli(["test", "--", process.execPath, COMMAND, "exit", "0"])).code).toBe(0);
    expect((await cli(["test", "--", process.execPath, COMMAND, "exit", "3"])).code).toBe(3);
  });

  it("runs the command without a shell: every argument arrives as it was given", async () => {
    const tricky = ["$(echo hi)", "a b", "; rm -rf /", "*", "'q'"];
    const { code } = await cli(["test", "--", process.execPath, COMMAND, "args", join(dir, "args.json"), ...tricky]);
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "args.json"), "utf8"))).toEqual(tricky);
  });

  it("keeps the command's code when tests failed, and prints the counts", async () => {
    const { code, err } = await withJunit("all.xml", 2);
    expect(code).toBe(2);
    expect(err).toContain("pharn-guard: JUnit: 3 test(s) in 1 file(s), 2 failed\n");
    // The command decides, also when it exits 0 with failed tests in its report.
    expect((await withJunit("ignored.xml", 0)).code).toBe(0);
  });

  it("keeps the command's code when no JUnit file was found", async () => {
    const { code, err } = await cli([
      "test",
      "--junit",
      "out/missing.xml",
      "--",
      process.execPath,
      COMMAND,
      "exit",
      "1",
    ]);
    expect(code).toBe(1);
    expect(err).toContain("pharn-guard: JUNIT_NOT_FOUND:");
  });

  it("exits 128 + n when a signal stopped the command", async () => {
    const { code, err } = await cli(["test", "--", process.execPath, COMMAND, "signal", "SIGTERM"]);
    expect(code).toBe(128 + 15);
    expect(err).toContain("stopped by SIGTERM");
  });

  it("prints what it would do with --dry-run and runs nothing", async () => {
    const { code, out } = await cli([
      "test",
      "--dry-run",
      "--junit",
      "out/x.xml",
      "--",
      process.execPath,
      COMMAND,
      "args",
      join(dir, "dry.json"),
      "a b",
    ]);
    expect(code).toBe(0);
    expect(out).toContain(`pharn-guard test (dry run): would run: ${process.execPath} ${COMMAND} args`);
    expect(out).toContain('"a b"');
    expect(out).toContain("pharn-guard test (dry run): would read JUnit from: out/x.xml");
    expect(() => readFileSync(join(dir, "dry.json"))).toThrow();
  });

  it("exits 2 on a usage or file problem", async () => {
    expect((await cli(["test"])).code).toBe(2);
    expect((await cli(["test", "--"])).code).toBe(2);
    expect((await cli(["test", "--bogus", "--", "x"])).code).toBe(2);
    expect((await cli(["test", "--junit", "../up/*.xml", "--", "x"])).code).toBe(2);
    // Removed with the quarantine list (CORE-1927): an unknown option, like any other.
    const removed = await cli(["test", "--quarantine-file", "q.json", "--", "x"]);
    expect(removed.code).toBe(2);
    expect(removed.err).toContain("--quarantine-file");
    const missing = await cli(["test", "--", join(dir, "no-such-command")]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("pharn-guard: could not run");
  });

  it("prints its help", async () => {
    const { code, out } = await cli(["test", "--help"]);
    expect(code).toBe(0);
    expect(out).toContain("pharn-guard test [options] -- <command> [args...]");
  });
});

describe("pharn-guard check --junit", { timeout: 60_000 }, () => {
  let repo: string;
  beforeAll(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-check-junit-")));
    const sh = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    sh("init", "-q", "-b", "main");
    sh("config", "user.email", "test@example.com");
    sh("config", "user.name", "test");
    sh("config", "commit.gpgsign", "false");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
    sh("add", "-A");
    sh("commit", "-q", "-m", "base");
    sh("checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
    sh("add", "-A");
    sh("commit", "-q", "-m", "feature");
    mkdirSync(join(repo, "coverage"));
    writeFileSync(join(repo, "coverage/lcov.info"), `SF:${repo}/src/a.ts\nDA:1,1\nend_of_record\n`);
    mkdirSync(join(repo, "reports"));
    writeFileSync(join(repo, "reports/api.xml"), readFileSync(FAILING, "utf8"));
  });
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const check = (extra: string[]) =>
    cli(["check", "--base", "main", "--coverage", "coverage/lcov.info", "--format", "json", ...extra], repo);

  it("fills flaky; the verdict ignores the failed tests", async () => {
    const { code, out } = await check(["--junit", "reports/*.xml"]);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expectValidReport(report);
    expect(report.flaky).toEqual({
      uploaded: false,
      testCount: 3,
      failed: 2,
      quarantined: [],
      quarantinedFailures: 0,
      unquarantinedFailures: 2,
      unquarantined: ["api.orders::cancels an order", "api.users::creates a user"],
    });
    expect(report.verdict).not.toBe("fail");
  });

  it("adds nothing without --junit, and refuses a pattern outside the working directory", async () => {
    const report = JSON.parse((await check([])).out);
    expect(report.flaky).toBeUndefined();
    const outside = await check(["--junit", "/tmp/*.xml"]);
    expect(outside.code).toBe(2);
    expect(outside.err).toContain('--junit "/tmp/*.xml"');
    expect((await check(["--junit", "reports/*.xml", "--quarantine-file", "q.json"])).code).toBe(2);
  });
});
