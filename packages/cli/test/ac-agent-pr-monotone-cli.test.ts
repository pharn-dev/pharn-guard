import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

/** The paths a unified diff names on either side, so the fake repository tracks them. */
function diffPaths(diff: string): string[] {
  const paths = new Set<string>();
  for (const match of diff.matchAll(/^diff --git a\/(.+) b\/(.+)$/gm)) {
    paths.add(match[1] as string);
    paths.add(match[2] as string);
  }
  return [...paths];
}

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

async function runPolicyCli(policy: unknown, diff: string, extra: string[]): Promise<CliRun> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-agent-pr-mono-")));
  try {
    mkdirSync(join(dir, "coverage"), { recursive: true });
    writeFileSync(join(dir, "coverage/lcov.info"), read("fixtures/golden/coverage.info").replaceAll(GOLDEN_ROOT, dir));
    mkdirSync(join(dir, "policy"), { recursive: true });
    writeFileSync(join(dir, POLICY_PATH), JSON.stringify(policy));

    const { main } = await import("../src/main.js");
    const out: string[] = [];
    const err: string[] = [];
    const tracked = [...new Set(["AGENTS.md", POLICY_PATH, "src/a.ts", "src/b.ts", ...diffPaths(diff)])];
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
    const code = await main(
      ["check", "--coverage", "coverage/lcov.info", "--policy-file", POLICY_PATH, "--format", "json", ...extra],
      deps,
    );
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function policyRepo(policy: unknown, diff: string, extra: string[]): Promise<Report> {
  const run = await runPolicyCli(policy, diff, extra);
  expect(run.stdout, `stderr: ${run.stderr}`).not.toBe("");
  return JSON.parse(run.stdout) as Report;
}

/**
 * Every org-policy fixture under `fixtures/policy-rules` that has a `policy.json`, each with the diffs beside it, or
 * with a two-file change when it has none.
 */
function policyFixtureCases(): { name: string; policy: unknown; diff: string }[] {
  const base = new URL("fixtures/policy-rules/", ROOT);
  const entries = (readdirSync(base, { recursive: true }) as string[]).map((p) => p.split("\\").join("/")).sort();
  const cases: { name: string; policy: unknown; diff: string }[] = [];
  for (const entry of entries.filter((p) => p === "policy.json" || p.endsWith("/policy.json"))) {
    const dirName = entry.slice(0, -"policy.json".length);
    const policy: unknown = JSON.parse(read(`fixtures/policy-rules/${entry}`));
    const diffs = entries.filter(
      (p) => p.startsWith(dirName) && p.endsWith(".diff") && !p.slice(dirName.length).includes("/"),
    );
    if (diffs.length === 0) cases.push({ name: `${dirName}(two-file change)`, policy, diff: DIFF_TWO });
    for (const diff of diffs) cases.push({ name: diff, policy, diff: read(`fixtures/policy-rules/${diff}`) });
  }
  return cases;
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

  const cases = policyFixtureCases();
  const added: string[] = [];

  it("the sweep finds the org-policy fixtures, P11 and P14 among them", () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    expect(cases.some((c) => c.name.startsWith("p11/"))).toBe(true);
    expect(cases.some((c) => c.name.startsWith("p14/"))).toBe(true);
  });

  it.each(cases)(
    "every org-policy fixture: $name never gets a better verdict or exit code with the flag",
    async (c) => {
      const without = await runPolicyCli(c.policy, c.diff, []);
      const withFlag = await runPolicyCli(c.policy, c.diff, ["--agent-pr"]);
      if (without.code === 2) {
        // A policy the CLI refuses is refused with the flag too.
        expect(withFlag.code, withFlag.stderr).toBe(2);
        return;
      }
      expect(withFlag.code, `${without.code} -> ${withFlag.code}: ${withFlag.stderr}`).toBeGreaterThanOrEqual(
        without.code,
      );
      expect(withFlag.code, withFlag.stderr).not.toBe(2);
      const before = JSON.parse(without.stdout) as Report;
      const after = JSON.parse(withFlag.stdout) as Report;
      expectMonotone(before, after);
      if (after.messages.length > before.messages.length) added.push(c.name);
    },
  );

  it("the sweep is not empty: the flag adds findings for the P11 and P14 fixtures", () => {
    expect(added.some((name) => name.startsWith("p11/"))).toBe(true);
    expect(added.some((name) => name.startsWith("p14/"))).toBe(true);
  });
});
