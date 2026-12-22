import type { Report } from "@pharn-guard/core";
import { describe, expect, it, vi } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { EXIT_ERROR, EXIT_OK, main } from "../src/main.js";
import { coverage, fakeDeps, fixture } from "./fake-deps.js";

// CORE-473 (L4.2): `pharn-guard check --task-contract <path>`. The caller names the file; the CLI looks for none and makes
// no network call, so a file that only names a task gives no contract.

const WHOLE = fixture("task-contract/valid/whole.json");

async function cli(args: string[], files: Record<string, string> = {}) {
  const deps = fakeDeps({ ...coverage, ...files });
  deps.lstat = async (path) => (files[path] === undefined ? null : { kind: "file", size: files[path].length });
  const reads: string[] = [];
  const { readFile } = deps;
  deps.readFile = async (path) => {
    reads.push(path);
    return readFile(path);
  };
  const code = await main(["check", "--coverage", "lcov.info", "--base", "main", ...args], deps);
  return { code, out: deps.out, err: deps.err, reads };
}
async function json(args: string[], files: Record<string, string> = {}) {
  const run = await cli([...args, "--format", "json"], files);
  const report = JSON.parse(run.out) as Report;
  expectValidReport(report);
  return { ...run, report, codes: report.messages.map((m) => m.code).filter((c) => c.startsWith("TASK_CONTRACT_")) };
}

describe("cli: --task-contract", () => {
  it("names the file as the source, relative to where the CLI runs", async () => {
    const { report, codes } = await json(["--task-contract", "c.json"], { "/repo/sub/c.json": WHOLE });
    expect(report.spec).toEqual({
      source: "file",
      taskId: "CORE-1234",
      counts: { criteria: 1, tests: 1, allowedPaths: 2, protectedPaths: 1 },
      testResults: { checked: false, reason: "no-junit" },
      signals: [],
    });
    expect(codes).toEqual(["TASK_CONTRACT_TESTS_NOT_CHECKED"]);
    const { out, code } = await cli(["--task-contract", "c.json"], { "/repo/sub/c.json": WHOLE });
    expect(code).toBe(EXIT_OK);
    expect(out).toContain("Task contract `CORE-1234` from the file the caller named: 1 criterion, 1 test,");
    expect(out).not.toContain("expired token");
  });

  it("without the flag the report is the one it was, also with a contract in the repository", async () => {
    const plain = await cli(["--format", "json"]);
    const committed = await cli(["--format", "json"], {
      "/repo/task-contract.json": WHOLE,
      "/repo/sub/task-contract.json": WHOLE,
    });
    expect(committed.out).toBe(plain.out);
    expect(plain.out).not.toContain('"spec"');
    expect(committed.reads.filter((path) => path.includes("contract"))).toEqual([]);
  });

  it("gives no contract and one message for a file that only names a task, and asks nobody", async () => {
    const network = vi.spyOn(globalThis, "fetch");
    const { report, codes, code } = await json(["--task-contract", "c.json"], {
      "/repo/sub/c.json": fixture("task-contract/valid/reference.json"),
    });
    expect(report.spec).toEqual({ source: "none", taskId: "tsk_8f2c1a", reason: "reference-only", signals: [] });
    expect(codes).toEqual(["TASK_CONTRACT_UNAVAILABLE"]);
    expect(code).toBe(EXIT_OK);
    expect(network).not.toHaveBeenCalled();
    network.mockRestore();
  });

  it("warns about a file that is missing or broken, and does not exit 2", async () => {
    for (const files of [{}, { "/repo/sub/c.json": "{" }]) {
      const { report, codes, code } = await json(["--task-contract", "c.json"], files);
      expect(report.spec).toEqual({ source: "none", taskId: null, reason: "unusable", signals: [] });
      expect(codes).toEqual(["TASK_CONTRACT_UNUSABLE"]);
      expect(code).toBe(EXIT_OK);
    }
  });

  it("refuses an empty path", async () => {
    const { code, err } = await cli(["--task-contract", " "]);
    expect(code).toBe(EXIT_ERROR);
    expect(err).toBe(
      "pharn-guard: --task-contract must not be empty: name the task contract file, or leave --task-contract out\n",
    );
  });
});

// CORE-475 (SC02): with --junit, the tests the contract's criteria name are looked up in the results.
describe("cli: --task-contract with --junit", () => {
  const TEST = "src/auth.test.ts::auth > rejects an expired token";
  const results = (child = "") =>
    `<testsuite><testcase classname="src/auth.test.ts" name="auth &gt; rejects an expired token">${child}</testcase></testsuite>`;

  async function check(args: string[], files: Record<string, string>) {
    const all: Record<string, string> = { "/repo/sub/c.json": WHOLE, ...files };
    const deps = fakeDeps({ ...coverage, ...all });
    deps.lstat = async (path) =>
      all[path] !== undefined
        ? { kind: "file", size: all[path].length }
        : path === "/repo" || path === "/repo/sub"
          ? { kind: "directory", size: 0 }
          : null;
    deps.listDir = async () => [{ name: "j.xml", kind: "file" }];
    const base = [
      "check",
      "--coverage",
      "lcov.info",
      "--base",
      "main",
      "--task-contract",
      "c.json",
      "--junit",
      "j.xml",
    ];
    const code = await main([...base, "--format", "json", ...args], deps);
    const report = JSON.parse(deps.out) as Report;
    expectValidReport(report);
    return { code, report, level: report.messages.find((m) => m.code === "TASK_CONTRACT_SC02")?.level };
  }

  it("passes, or warns with exit 0", async () => {
    const passed = await check([], { "/repo/sub/j.xml": results() });
    expect(passed.report.spec?.testResults).toEqual({ checked: true, passed: 1, notPassed: 0 });
    const failed = await check([], { "/repo/sub/j.xml": results("<failure/>") });
    expect(failed.report.spec?.signals).toMatchObject([{ criterion: "AC1", test: TEST, result: "failed" }]);
    expect([failed.level, failed.code]).toEqual(["warn", EXIT_OK]);
  });

  it("does not count a test on the --quarantine-file list", async () => {
    const { report } = await check(["--quarantine-file", "q.json"], {
      "/repo/sub/j.xml": results(),
      "/repo/sub/q.json": JSON.stringify([TEST]),
    });
    expect(report.spec?.signals).toMatchObject([{ result: "quarantined" }]);
  });

  it("a policy file's block warns: the contract is the caller's own", async () => {
    const { report, level, code } = await check(["--policy-file", "sub/p.json"], {
      "/repo/sub/j.xml": results("<failure/>"),
      "/repo/sub/p.json": JSON.stringify({ version: 1, spec: { signals: { SC02: "block" } } }),
    });
    expect([level, code]).toEqual(["warn", EXIT_OK]);
    expect(report.spec?.testResults?.limitedBySource).toBe(true);
  });
});
