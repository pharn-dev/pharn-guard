import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { requiredDeps, type StreamedFake } from "../../node-io/test/required-deps.js";
import { coverage, fakeDeps } from "./fake-deps.js";

// CORE-811. --agent-pr may only add findings: no verdict gets better, and every message code of the undeclared run
// still appears at least as often.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const GOLDEN_ROOT = "/home/runner/work/demo/demo";
const POLICY_PATH = "policy/org.json";
const rank = (verdict: Report["verdict"]): number => (verdict === "pass" ? 0 : verdict === "warn" ? 1 : 2);

const DIFF_ONE = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -2,0 +3 @@",
  "+x",
  "",
].join("\n");

const DIFF_TWO = [
  DIFF_ONE.trimEnd(),
  "diff --git a/src/b.ts b/src/b.ts",
  "index 3333333..4444444 100644",
  "--- a/src/b.ts",
  "+++ b/src/b.ts",
  "@@ -2,0 +3 @@",
  "+y",
  "",
].join("\n");

async function realReadFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

function counts(codes: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const code of codes) map.set(code, (map.get(code) ?? 0) + 1);
  return map;
}

function expectMonotone(without: Report, withFlag: Report): void {
  expectValidReport(without);
  expectValidReport(withFlag);
  expect(rank(withFlag.verdict), `${without.verdict} -> ${withFlag.verdict}`).toBeGreaterThanOrEqual(
    rank(without.verdict),
  );
  const before = counts(without.messages.map((m) => m.code));
  const after = counts(withFlag.messages.map((m) => m.code));
  for (const [code, n] of before) {
    expect(after.get(code) ?? 0, code).toBeGreaterThanOrEqual(n);
  }
}

async function policyRepo(policy: unknown, diff: string, extra: string[]): Promise<Report> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-agent-pr-mono-")));
  try {
    mkdirSync(join(dir, "coverage"), { recursive: true });
    writeFileSync(join(dir, "coverage/lcov.info"), read("fixtures/golden/coverage.info").replaceAll(GOLDEN_ROOT, dir));
    mkdirSync(join(dir, "policy"), { recursive: true });
    writeFileSync(join(dir, POLICY_PATH), JSON.stringify(policy));

    const { main } = await import("../src/main.js");
    const out: string[] = [];
    const err: string[] = [];
    const tracked = ["AGENTS.md", POLICY_PATH, "src/a.ts", "src/b.ts"];
    const deps = {
      ...requiredDeps((): StreamedFake => deps),
      cwd: dir,
      git: async (args: string[]) => {
        if (args.includes("ls-files"))
          return args.includes("-z") ? `${tracked.join("\0")}\0` : `${tracked.join("\n")}\n`;
        if (args.includes("--show-toplevel")) return `${dir}\n`;
        if (args[0] === "ls-tree") return "";
        if (args.includes("diff")) return diff;
        return "1111111111111111111111111111111111111111\n";
      },
      readFile: realReadFile,
      listDir: () => Promise.reject(new Error("unexpected listDir")),
      resolvePath: (...segments: string[]) => resolve(...segments),
      stdout: (text: string) => {
        out.push(text);
      },
      stderr: (text: string) => {
        err.push(text);
      },
    };
    await main(
      ["check", "--coverage", "coverage/lcov.info", "--policy-file", POLICY_PATH, "--format", "json", ...extra],
      deps,
    );
    const stdout = out.join("");
    expect(stdout, `stderr: ${err.join("")}`).not.toBe("");
    return JSON.parse(stdout) as Report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("CLI --agent-pr only adds findings", { timeout: 60_000 }, () => {
  it("a golden run with no policy keeps the same report with and without the flag", async () => {
    const { main } = await import("../src/main.js");
    const run = async (extra: string[]) => {
      const deps = fakeDeps(coverage);
      await main(["check", "--coverage", "lcov.info", "--format", "json", ...extra], deps);
      return JSON.parse(deps.out) as Report;
    };
    const without = await run([]);
    const withFlag = await run(["--agent-pr"]);
    expectMonotone(without, withFlag);
    expect(withFlag).toEqual(without);
  });

  it("a policy with protected paths: the flag can add P11 and never improves the verdict", async () => {
    const policy = { version: 1, agents: { protected_paths: ["src/**"] } };
    const without = await policyRepo(policy, DIFF_ONE, []);
    const withFlag = await policyRepo(policy, DIFF_ONE, ["--agent-pr"]);
    expectMonotone(without, withFlag);
    expect((without.policy?.violations ?? []).filter((v) => v.id === "P11")).toEqual([]);
    expect((withFlag.policy?.violations ?? []).filter((v) => v.id === "P11").map((v) => v.path)).toEqual(["src/a.ts"]);
  });

  it("a policy with max_files: the flag can add P14 and never improves the verdict", async () => {
    const policy = { version: 1, agents: { max_files: 1 } };
    const without = await policyRepo(policy, DIFF_TWO, []);
    const withFlag = await policyRepo(policy, DIFF_TWO, ["--agent-pr"]);
    expectMonotone(without, withFlag);
    expect(without.messages.map((m) => m.code)).not.toContain("POLICY_P14");
    expect(withFlag.messages.map((m) => m.code)).toContain("POLICY_P14");
  });
});
