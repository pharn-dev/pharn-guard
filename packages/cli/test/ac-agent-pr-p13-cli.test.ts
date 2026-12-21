import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Report } from "@pharn-guard/core";
import { afterAll, describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";

// CORE-811. `--agent-pr` makes the CLI run org-policy rule P13 under a policy file: it reads the agent settings file
// the change touches at the merge base and at HEAD from committed objects, the same files the Action compares. The CLI
// runs with its real Node deps on a temporary git repository whose feature commit widens `.claude/settings.json`.

const ROOT = new URL("../../../", import.meta.url);
const p13 = (name: string) => readFileSync(new URL(`fixtures/policy-rules/p13/${name}`, ROOT), "utf8");
const SENTINEL = "SENTINEL-ALLOW-7f3a";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A base commit with the policy file and the agent settings, a feature commit that widens them, and an lcov file. */
function repo(): string {
  // realpath: on macOS tmpdir() is behind a symlink, while git and coverage tools report physical paths.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-agent-pr-p13-cli-")));
  dirs.push(dir);
  const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "test@example.com");
  sh("config", "user.name", "test");
  sh("config", "commit.gpgsign", "false");
  put("src/math.ts", "export const a = 1;\nexport const b = 2;\n");
  put("policy/org.json", p13("check/policy.json"));
  put(".claude/settings.json", p13("settings/base.json.txt"));
  sh("add", "-A");
  sh("commit", "-q", "-m", "base");
  sh("checkout", "-q", "-b", "feature");
  put("src/math.ts", "export const a = 1;\nexport const b = 3;\nexport const c = 4;\n");
  put(".claude/settings.json", p13("settings/allow-grew.json.txt"));
  sh("add", "-A");
  sh("commit", "-q", "-m", "feature");
  put("coverage/lcov.info", `SF:${dir}/src/math.ts\nDA:1,1\nDA:2,1\nDA:3,1\nend_of_record\n`);
  return dir;
}

async function run(dir: string, extra: string[]): Promise<{ code: number; out: string; report: Report }> {
  const { main } = await import("../src/main.js");
  const { nodeDeps } = await import("../src/nodeDeps.js");
  const deps = nodeDeps(dir);
  let out = "";
  let err = "";
  deps.stdout = (text) => {
    out += text;
  };
  deps.stderr = (text) => {
    err += text;
  };
  const code = await main(
    [
      "check",
      "--base",
      "main",
      "--coverage",
      "coverage/lcov.info",
      "--policy-file",
      "policy/org.json",
      "--format",
      "json",
      ...extra,
    ],
    deps,
  );
  expect(out, err).not.toBe("");
  return { code, out, report: JSON.parse(out) as Report };
}

const p13Of = (report: Report) => (report.policy?.violations ?? []).filter((v) => v.id === "P13");

describe("pharn-guard check --agent-pr runs P13 under a policy file", () => {
  it("CORE-811: a change that widens .claude/settings.json gets no P13 without the flag and a P13 block with it, naming the evidence as a declaration by the caller", async () => {
    const dir = repo();

    const without = await run(dir, []);
    expectValidReport(without.report);
    expect(without.report.policy, "the policy file was applied").toBeDefined();
    expect(p13Of(without.report)).toEqual([]);
    expect(without.report.messages.map((m) => m.code)).not.toContain("POLICY_P13");

    const withFlag = await run(dir, ["--agent-pr"]);
    expectValidReport(withFlag.report);
    expect(p13Of(withFlag.report).map((v) => [v.severity, v.path])).toEqual([["block", ".claude/settings.json"]]);
    const text = withFlag.report.messages.find((m) => m.code === "POLICY_P13")?.text ?? "";
    expect(text, text).toContain("a declaration by the caller");
    expect(withFlag.report.verdict).toBe("fail");
    expect(withFlag.code).toBe(1);
    expect(withFlag.code).toBeGreaterThanOrEqual(without.code);
    expect(withFlag.report.meta, "a CLI report stays without meta").toBeUndefined();
    // The widened rule itself never reaches the report.
    expect(withFlag.out).not.toContain(SENTINEL);
  }, 120_000);
});
