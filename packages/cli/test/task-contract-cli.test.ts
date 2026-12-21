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
      signals: [],
    });
    expect(codes).toEqual([]);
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
